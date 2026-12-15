import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_TERMINAL_INTENTS,
  TERMINAL_INTENT_FILE,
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

  it.runIf(process.platform !== "win32")("reports a warning and keeps the record when the directory flush fails", () => {
    fsyncs.failCode = "EIO";
    const intents = log();
    intents.retain("daemon-session-1", "task-1", "completed", "done");
    expect(intents.pending).toHaveLength(1);
    expect(file()).toHaveLength(1);
    expect(messages("warn")).toEqual([expect.stringContaining("was written, but its directory entry may not survive a crash")]);
  });
});
