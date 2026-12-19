import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_TERMINAL_INTENTS,
  TERMINAL_INTENT_FILE,
  TERMINAL_INTENT_PASS_TIMEOUT_MS,
  TERMINAL_INTENT_RETENTION_MS,
  TerminalIntentLog,
  terminalIntentUpdates,
} from "../src/terminal-intent.js";
import type { TerminalIntent, TerminalIntentEvent } from "../src/types.js";

const fsyncs = vi.hoisted(() => ({ file: 0, dir: 0, failCode: null as string | null }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const fsyncSync = (fd: number) => {
    const isDir = actual.fstatSync(fd).isDirectory();
    fsyncs[isDir ? "dir" : "file"]++;
    if (isDir && fsyncs.failCode) throw Object.assign(new Error("directory flush failed"), { code: fsyncs.failCode });
    return actual.fsyncSync(fd);
  };
  return { ...actual, fsyncSync };
});
const START = Date.parse("2026-06-01T00:00:00.000Z");

let dataDir: string;
let events: TerminalIntentEvent[];
let clock: { now: number };

const log = () => new TerminalIntentLog(dataDir, { onEvent: (event) => events.push(event) }, () => clock.now);
const path = () => join(dataDir, TERMINAL_INTENT_FILE);
const file = () => JSON.parse(readFileSync(path(), "utf8")) as TerminalIntent[];
const recorded = (status = "completed", lastProgress: string = "done"): TerminalIntent => ({
  sessionId: "daemon-session-1",
  taskId: "task-1",
  status,
  lastProgress,
  recordedAt: new Date(START).toISOString(),
});
const messages = (level: TerminalIntentEvent["level"]) => events.filter((event) => event.level === level).map((event) => event.message);
const resetSaves = () => { fsyncs.file = 0; fsyncs.dir = 0; };
const pendingIds = (intents: TerminalIntentLog) => intents.pending.map((intent) => intent.sessionId);
const fileIds = () => file().map((intent) => intent.sessionId);
const bothIds = (intents: TerminalIntentLog) => [pendingIds(intents), fileIds()];
const stored = (sessionId: string, recordedAt: string): TerminalIntent => ({ sessionId, taskId: `task-${sessionId}`, status: "completed", recordedAt, lastProgress: "done" });
const givenUpLine = (sessionId: string, why: string) =>
  `Session outcome unresolved: completed for session ${sessionId} (task task-${sessionId}) was given up because ${why}. The session stays as the API has it until the API's own recovery settles it.`;

describe("TerminalIntentLog", () => {
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "orcy-terminal-intent-"));
    events = [];
    clock = { now: START };
    fsyncs.file = 0;
    fsyncs.dir = 0;
    fsyncs.failCode = null;
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("reports an unreadable record and treats it as empty", () => {
    writeFileSync(path(), "{not json");

    expect(log().pending).toEqual([]);
    expect(messages("error")).toEqual([expect.stringContaining("could not be read")]);
  });

  it("evicts the oldest outcome with an error line when the 65th arrives", () => {
    const intents = log();
    for (let index = 0; index <= MAX_TERMINAL_INTENTS; index++) {
      intents.retain(`daemon-session-${index}`, `task-${index}`, "completed", null);
    }

    expect(intents.pending).toHaveLength(MAX_TERMINAL_INTENTS);
    expect(intents.pending[0]!.sessionId).toBe("daemon-session-1");
    expect(file()).toHaveLength(MAX_TERMINAL_INTENTS);
    expect(messages("error")).toEqual([
      expect.stringContaining("completed for session daemon-session-0 (task task-0) was given up because only 64 outcomes are kept"),
    ]);
  });

  it("drops an outcome older than 24 hours with an error line, at the next start and before a retry", async () => {
    const expired = `${TERMINAL_INTENT_RETENTION_MS / 3_600_000} hours passed without an acknowledgement`;
    writeFileSync(path(), JSON.stringify([
      { ...recorded(), recordedAt: new Date(START - TERMINAL_INTENT_RETENTION_MS - 1).toISOString() },
    ]));

    expect(log().pending).toEqual([]);
    expect(file()).toEqual([]);
    expect(messages("error")).toEqual([expect.stringContaining(`for session daemon-session-1 (task task-1) was given up because ${expired}`)]);

    // Still inside the bound the outcome is delivered; one ms past it, it is given up without a request.
    events = [];
    const aging = log();
    aging.retain("daemon-session-2", "task-2", "failed", "timed out");
    clock.now = START + TERMINAL_INTENT_RETENTION_MS - 1;
    expect(await aging.flush(async () => undefined)).toEqual([]);
    expect(messages("error")).toEqual([]);

    events = [];
    clock.now = START;
    const late = log();
    late.retain("daemon-session-3", "task-3", "failed", "timed out");
    clock.now = START + TERMINAL_INTENT_RETENTION_MS;
    const delivered = vi.fn(async () => undefined);
    expect(await late.flush(delivered)).toEqual([]);
    expect(delivered).not.toHaveBeenCalled();
    expect(file()).toEqual([]);
    expect(messages("error")).toEqual([expect.stringContaining("daemon-session-3")]);
  });

  it("gives up an outcome dated after the daemon's clock, at the next start and before a retry", async () => {
    const future = new Date(START + 3_600_000).toISOString();
    const reason = (dated: string, now: number) => `its record is dated ${dated}, more than 5 minutes after the daemon's clock (${new Date(now).toISOString()})`;
    writeFileSync(path(), JSON.stringify([{ ...recorded(), recordedAt: future }]));
    expect(log().pending).toEqual([]);
    expect(file()).toEqual([]);
    expect(messages("error")).toEqual([expect.stringContaining(reason(future, START))]);

    events = [];
    const retained = log();
    retained.retain("daemon-session-2", "task-2", "failed", "timed out");
    clock.now = START - 3_600_000;
    const delivered = vi.fn(async () => undefined);
    expect(await retained.flush(delivered)).toEqual([]);
    expect(delivered).not.toHaveBeenCalled();
    expect(file()).toEqual([]);
    expect(messages("error")).toEqual([expect.stringContaining(`daemon-session-2 (task task-2) was given up because ${reason(recorded().recordedAt, clock.now)}`)]);

    // Control: a record dated exactly at the clock is kept and delivered.
    events = [];
    clock.now = START;
    const onTime = log();
    onTime.retain("daemon-session-3", "task-3", "completed", "done");
    const accepted = vi.fn(async () => undefined);
    expect(await onTime.flush(accepted)).toEqual([]);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(messages("error")).toEqual([]);

    // Control: a record dated one minute ahead is within the skew tolerance and is delivered.
    events = [];
    writeFileSync(path(), JSON.stringify([{ ...recorded(), sessionId: "daemon-session-4", recordedAt: new Date(START + 60_000).toISOString() }]));
    const skewed = log();
    const deliverSkewed = vi.fn(async () => undefined);
    expect(await skewed.flush(deliverSkewed)).toEqual([]);
    expect(deliverSkewed).toHaveBeenCalledTimes(1);
    expect(messages("error")).toEqual([]);
  });

  it("saves once at a start that gives up five expired outcomes", () => {
    const old = new Date(START - TERMINAL_INTENT_RETENTION_MS - 1).toISOString();
    writeFileSync(path(), JSON.stringify([0, 1, 2, 3, 4].map((index) => stored(`expired-${index}`, old))));
    resetSaves();
    const intents = log();
    expect([fsyncs.file, fsyncs.dir]).toEqual([1, process.platform === "win32" ? 0 : 1]);
    expect(bothIds(intents)).toEqual([[], []]);
    expect(messages("error")).toHaveLength(5);
  });

  it("keeps live outcomes and gives up the rest at one start in one save", () => {
    const old = new Date(START - TERMINAL_INTENT_RETENTION_MS - 1).toISOString(), future = new Date(START + 3_600_000).toISOString();
    const expired = `${TERMINAL_INTENT_RETENTION_MS / 3_600_000} hours passed without an acknowledgement`;
    const dated = `its record is dated ${future}, more than 5 minutes after the daemon's clock (${recorded().recordedAt})`;
    writeFileSync(path(), JSON.stringify([stored("kept", recorded().recordedAt), stored("expired", old), stored("future", future), stored("kept-2", recorded().recordedAt)]));
    resetSaves();
    const intents = log();
    expect([fsyncs.file, ...bothIds(intents)]).toEqual([1, ["kept", "kept-2"], ["kept", "kept-2"]]);
    expect(messages("error")).toEqual([givenUpLine("expired", expired), givenUpLine("future", dated)]);
  });

  it("writes nothing at a start that gives up no outcome", () => {
    writeFileSync(path(), JSON.stringify([stored("kept", recorded().recordedAt), stored("kept-2", recorded().recordedAt)])); resetSaves();
    const intents = log();
    expect([fsyncs.file, fsyncs.dir]).toEqual([0, 0]);
    expect(bothIds(intents)).toEqual([["kept", "kept-2"], ["kept", "kept-2"]]);
  });

  it("saves once when a start normalizes a record and gives up another", () => {
    writeFileSync(path(), JSON.stringify([{ ...stored("kept", recorded().recordedAt), lastProgress: null }, stored("expired", new Date(START - TERMINAL_INTENT_RETENTION_MS - 1).toISOString())]));
    const expired = `${TERMINAL_INTENT_RETENTION_MS / 3_600_000} hours passed without an acknowledgement`;
    resetSaves();
    const intents = log();
    expect([fsyncs.file, fsyncs.dir]).toEqual([1, process.platform === "win32" ? 0 : 1]);
    expect([intents.pending, file(), messages("error")]).toEqual([[{ sessionId: "kept", taskId: "task-kept", status: "completed", recordedAt: recorded().recordedAt }], intents.pending, [givenUpLine("expired", expired)]]);
  });

  it("keeps an outcome the API did not acknowledge and gives one up only on a final 4xx refusal", async () => {
    const cases: Array<[unknown, boolean]> = [
      [new TypeError("fetch failed"), true],
      [Object.assign(new Error("busy"), { status: 500 }), true],
      [Object.assign(new Error("unauthorized"), { status: 401 }), true],
      [Object.assign(new Error("limited"), { status: 429 }), true],
      [Object.assign(new Error("bad request"), { status: 400 }), false],
      [Object.assign(new Error("forbidden"), { status: 403 }), false],
      [Object.assign(new Error("gone"), { status: 404 }), false],
    ];
    for (const [error, kept] of cases) {
      events = [];
      const intents = log();
      intents.retain("daemon-session-1", "task-1", "completed", "done");

      expect(await intents.flush(async () => Promise.reject(error))).toEqual(kept ? ["daemon-session-1"] : []);
      expect(messages("error")).toEqual(kept ? [] : [expect.stringContaining("the API refused it with")]);
    }
  });

  it("removes the live token from a fresh record, and every other id from a record read back from disk", async () => {
    const agentKey = "123e4567-e89b-12d3-a456-426614174000-0123456789abcdef0123456789abcdef";
    const daemonToken = `daemon-${"a".repeat(48)}`;
    // An execution token has the shape of every other id: a record read back from disk cannot tell them apart.
    const taskId = "abcde123-4f5a-6b7c-8d9e-0fa1b2c3d4e5";
    const sessionId = "fedcba98-7654-3210-0fed-cba987654321";
    const someToken = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    writeFileSync(path(), JSON.stringify([
      { ...recorded("failed", `key=${agentKey} daemon=${daemonToken}`), apiKey: "not-a-field-of-the-record" },
      recorded("completed", "x".repeat(10_001)),
      { ...recorded("released"), lastProgress: null },
      { ...recorded("lost", `session ${sessionId} task ${taskId.toUpperCase()} ran under ${someToken}`), sessionId, taskId },
    ]));
    const intents = log();

    // Scrubbed as soon as it is read, so nothing waits for a replay to make the record safe.
    const stored = readFileSync(path(), "utf8");
    expect(stored).not.toContain(agentKey);
    expect(stored).not.toContain(daemonToken);
    expect(stored).not.toContain(someToken);
    expect(stored).not.toContain("not-a-field-of-the-record");

    const sent: unknown[] = [];
    expect(await intents.flush(async (intent) => { sent.push(terminalIntentUpdates(intent)); })).toEqual([]);
    expect(sent).toEqual([
      { status: "failed", lastProgress: "key=[REDACTED] daemon=[REDACTED]" },
      { status: "completed", lastProgress: "x".repeat(10_000) },
      { status: "released" },
      // The record's own ids stay as printed, in any case; the task id is the one a worker is told to print.
      { status: "lost", lastProgress: `session ${sessionId} task ${taskId.toUpperCase()} ran under [REDACTED]` },
    ]);

    // An outcome this module records keeps every other id as the worker printed it: while the session is
    // live its own token is known, so exactly that one goes.
    const progress = intents.retain("daemon-session-2", "task-2", "failed", `mission ${someToken} key=${agentKey} done`);
    expect(progress).toBe(`mission ${someToken} key=[REDACTED] done`);
    expect(file()[0]!.lastProgress).toBe(progress);
    // Read back after a restart, the same record has lost that id: on disk the token can no longer be told apart.
    expect(log().pending[0]!.lastProgress).toBe("mission [REDACTED] key=[REDACTED] done");
    // A live token is removed by value whatever its shape, in any case.
    expect(intents.retain("daemon-session-3", "task-3", "failed", "ran under LEGACY-TOKEN-xyz", "legacy-token-xyz"))
      .toBe("ran under [REDACTED]");
  });

  it.runIf(process.platform !== "win32")("forces a stale 0o644 temporary to 0o600", () => {
    const stale = `${path()}.${process.pid}.tmp`;
    writeFileSync(stale, "stale", { mode: 0o644 });
    chmodSync(stale, 0o644);
    log().retain("daemon-session-1", "task-1", "completed", "done");
    expect(statSync(path()).mode & 0o777).toBe(0o600);
  });

  it.runIf(process.platform !== "win32")("creates a missing data directory at 0o700", () => {
    const created = join(dataDir, "created");
    new TerminalIntentLog(created, { onEvent: (event) => events.push(event) }, () => clock.now)
      .retain("daemon-session-1", "task-1", "completed", "done");
    expect(statSync(created).mode & 0o777).toBe(0o700);
  });

  it("flushes the temporary file and its directory once per save", () => {
    log().retain("daemon-session-1", "task-1", "completed", "done");
    if (process.platform !== "win32") expect(statSync(path()).mode & 0o777).toBe(0o600);
    expect([fsyncs.file, fsyncs.dir]).toEqual([1, process.platform === "win32" ? 0 : 1]);
  });

  it("saves once at the end of a pass that acknowledges five outcomes", async () => {
    const intents = log();
    for (let index = 1; index <= 5; index++) intents.retain(`daemon-session-${index}`, `task-${index}`, "completed", "done");
    resetSaves();
    expect(await intents.flush(async () => undefined)).toEqual([]);
    expect([fsyncs.file, fsyncs.dir]).toEqual([1, process.platform === "win32" ? 0 : 1]);
    expect(bothIds(intents)).toEqual([[], []]);
  });

  it("saves once for a mixed pass and keeps only the unacknowledged outcome", async () => {
    const intents = log();
    clock.now = START - TERMINAL_INTENT_RETENTION_MS - 1;
    intents.retain("expired-session", "task-expired", "failed", "timed out");
    clock.now = START;
    intents.retain("acked-session", "task-acked", "completed", "done");
    intents.retain("pending-session", "task-pending", "failed", "busy");
    resetSaves();
    const result = await intents.flush(async (intent) => {
      if (intent.sessionId === "pending-session") throw new TypeError("fetch failed");
    });
    expect(result).toEqual(["pending-session"]);
    expect(fsyncs.file).toBe(1);
    expect(bothIds(intents)).toEqual([["pending-session"], ["pending-session"]]);
    // The successful write cleared the marker: a following pass that removes nothing writes nothing.
    resetSaves();
    expect(await intents.flush(async () => Promise.reject(new TypeError("fetch failed")))).toEqual(["pending-session"]);
    expect(fsyncs.file).toBe(0);
  });

  it("saves nothing on an empty pass or when nothing is acknowledged", async () => {
    const intents = log();
    resetSaves();
    expect(await intents.flush(async () => undefined)).toEqual([]);
    expect(fsyncs.file).toBe(0);
    intents.retain("daemon-session-1", "task-1", "completed", "done");
    resetSaves();
    expect(await intents.flush(async () => Promise.reject(new TypeError("fetch failed")))).toEqual(["daemon-session-1"]);
    expect(fsyncs.file).toBe(0);
    expect(bothIds(intents)).toEqual([["daemon-session-1"], ["daemon-session-1"]]);
  });

  it.runIf(process.platform !== "win32")("keeps every outcome on disk when the pass's write fails", async () => {
    const intents = log();
    intents.retain("acked-session", "task-acked", "completed", "done"); intents.retain("pending-session", "task-pending", "failed", "busy");
    resetSaves();
    chmodSync(dataDir, 0o500);
    let result: string[] = [];
    try {
      result = await intents.flush(async (intent) => { if (intent.sessionId === "pending-session") throw new TypeError("fetch failed"); });
    } finally {
      chmodSync(dataDir, 0o700);
    }
    expect([result, pendingIds(intents), fileIds()]).toEqual([["pending-session"], ["pending-session"], ["acked-session", "pending-session"]]);
    expect(messages("error")).toEqual([expect.stringContaining(`${TERMINAL_INTENT_FILE} could not be updated; outcomes acknowledged in this pass will be delivered again after a restart`)]);
    // The failed write keeps the removal marker, so the next pass retries the save even though it removes nothing itself.
    resetSaves();
    expect(await intents.flush(async () => Promise.reject(new TypeError("fetch failed")))).toEqual(["pending-session"]);
    expect([fsyncs.file, fileIds()]).toEqual([1, ["pending-session"]]);
    // A successful publish outside a pass settles a marker left set by another failed pass-end write.
    intents.retain("acked-session", "task-acked", "completed", "done");
    chmodSync(dataDir, 0o500);
    try {
      await intents.flush(async (intent) => { if (intent.sessionId === "pending-session") throw new TypeError("fetch failed"); });
    } finally {
      chmodSync(dataDir, 0o700);
    }
    intents.retain("late-session", "task-late", "failed", "busy");
    resetSaves();
    expect(await intents.flush(async () => Promise.reject(new TypeError("fetch failed")))).toEqual(["pending-session", "late-session"]);
    expect(fsyncs.file).toBe(0);
    // The same settlement through a removal settled outside a pass.
    intents.retain("acked-session", "task-acked", "completed", "done");
    chmodSync(dataDir, 0o500);
    try {
      await intents.flush(async (intent) => { if (intent.sessionId !== "acked-session") throw new TypeError("fetch failed"); });
    } finally {
      chmodSync(dataDir, 0o700);
    }
    expect(intents.delivered("late-session", undefined)).toBe(false);
    resetSaves();
    expect(await intents.flush(async () => Promise.reject(new TypeError("fetch failed")))).toEqual(["pending-session"]);
    expect([fsyncs.file, fileIds()]).toEqual([0, ["pending-session"]]);
  });

  it("keeps an outcome retained while a delivery is in flight", async () => {
    const intents = log();
    intents.retain("acked-session", "task-acked", "completed", "done");
    await intents.flush(async (intent) => {
      if (intent.sessionId === "acked-session") intents.retain("late-session", "task-late", "failed", "late");
    });
    expect(bothIds(intents)).toEqual([["late-session"], ["late-session"]]);
  });

  it("saves once when a pass ends by an exception inside the loop", async () => {
    let calls = 0;
    const intents = new TerminalIntentLog(dataDir, { onEvent: (event) => events.push(event) }, () => { if (++calls === 4) throw new Error("clock exploded"); return START; });
    intents.retain("acked-session", "task-acked", "completed", "done"); intents.retain("boom-session", "task-boom", "failed", "timed out");
    resetSaves();
    await expect(intents.flush(async () => undefined)).rejects.toThrow("clock exploded");
    expect(fsyncs.file).toBe(1);
    expect(bothIds(intents)).toEqual([["boom-session"], ["boom-session"]]);
  });

  it("saves once when a pass runs out of time", async () => {
    const passController = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (ms === TERMINAL_INTENT_PASS_TIMEOUT_MS ? passController.signal : new AbortController().signal));
    try {
      const intents = log();
      intents.retain("acked-session", "task-acked", "completed", "done"); intents.retain("slow-session", "task-slow", "failed", "busy");
      resetSaves();
      const flushing = intents.flush(async (intent, signal) => {
        if (intent.sessionId === "slow-session") await new Promise<never>((_resolve, reject) => { if (signal?.aborted) reject(new Error("aborted")); else signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); });
      });
      passController.abort();
      await expect(flushing).resolves.toEqual(["slow-session"]);
      expect([fsyncs.file, fileIds()]).toEqual([1, ["slow-session"]]);
    } finally {
      timeout.mockRestore();
    }
  });

  it("saves at once for a delivery settled outside a pass", () => {
    const intents = log();
    intents.retain("daemon-session-1", "task-1", "completed", "done");
    resetSaves();
    expect(intents.delivered("daemon-session-1", undefined)).toBe(false);
    expect(fsyncs.file).toBe(1);
    expect(bothIds(intents)).toEqual([[], []]);
  });

  it.runIf(process.platform !== "win32")("reports a warning and keeps the record when the directory flush fails", () => {
    fsyncs.failCode = "EIO";
    const intents = log();
    intents.retain("daemon-session-1", "task-1", "completed", "done");
    expect(intents.pending).toHaveLength(1);
    expect(file()).toHaveLength(1);
    expect(messages("warn")).toEqual([expect.stringContaining("was written, but its directory entry may not survive a crash")]);
  });
});
