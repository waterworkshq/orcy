import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const HOUR = 60 * 60 * 1_000;
const START = Date.parse("2026-06-01T00:00:00.000Z");

let dataDir: string;
let events: TerminalIntentEvent[];
let clock: { now: number };

function log(): TerminalIntentLog {
  return new TerminalIntentLog(dataDir, { onEvent: (event) => events.push(event) }, () => clock.now);
}

const file = () => JSON.parse(readFileSync(join(dataDir, TERMINAL_INTENT_FILE), "utf8")) as TerminalIntent[];
const recorded = (status = "completed", lastProgress: string | null = "done"): TerminalIntent => ({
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
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("holds nothing for a data directory the previous version wrote", () => {
    // The version before this record left only credentials.json behind.
    writeFileSync(join(dataDir, "credentials.json"), "{}");

    expect(log().pending).toEqual([]);
    expect(events).toEqual([]);
  });

  it("reports an unreadable record and treats it as empty", () => {
    writeFileSync(join(dataDir, TERMINAL_INTENT_FILE), "{not json");

    expect(log().pending).toEqual([]);
    expect(messages("error")).toHaveLength(1);
    expect(messages("error")[0]).toContain("could not be read");
  });

  it("reports unreadable entries and keeps the rest", () => {
    writeFileSync(join(dataDir, TERMINAL_INTENT_FILE), JSON.stringify([recorded(), { sessionId: "x" }, recorded()]));
    const intents = log().pending;

    expect(intents).toHaveLength(2);
    expect(messages("error")).toEqual([expect.stringContaining("1 unreadable entries")]);
  });

  it("records before delivery and forgets once the API acknowledges", async () => {
    const intents = log();
    intents.retain("daemon-session-1", "task-1", "completed", "done");

    expect(file()).toEqual([recorded()]);

    expect(await intents.flush(async () => undefined)).toEqual([]);
    expect(file()).toEqual([]);
    expect(intents.pending).toEqual([]);
    expect(messages("info")).toEqual([
      "Session outcome acknowledged: completed for session daemon-session-1 (task task-1).",
    ]);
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
    writeFileSync(join(dataDir, TERMINAL_INTENT_FILE), JSON.stringify([
      { ...recorded(), recordedAt: new Date(START - TERMINAL_INTENT_RETENTION_MS - 1).toISOString() },
    ]));
    const stale = log();
    expect(stale.pending).toEqual([]);
    expect(file()).toEqual([]);
    expect(messages("error")).toEqual([
      expect.stringContaining("completed for session daemon-session-1 (task task-1) was given up because 24 hours passed"),
    ]);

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
    expect(delivered).toHaveBeenCalledTimes(0);
    expect(late.pending).toEqual([]);
    expect(file()).toEqual([]);
    expect(messages("error")).toEqual([expect.stringContaining("daemon-session-3")]);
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
      expect(intents.pending).toHaveLength(kept ? 1 : 0);
      expect(messages("error")).toEqual(kept ? [] : [expect.stringContaining("the API refused it with")]);
    }
  });

  it("scrubs and caps a hand-written record before replaying it", async () => {
    const agentKey = "123e4567-e89b-12d3-a456-426614174000-0123456789abcdef0123456789abcdef";
    const daemonToken = `daemon-${"a".repeat(48)}`;
    writeFileSync(join(dataDir, TERMINAL_INTENT_FILE), JSON.stringify([
      { ...recorded("failed", `key=${agentKey} daemon=${daemonToken}`), apiKey: "not-a-field-of-the-record" },
      recorded("completed", "x".repeat(10_001)),
      recorded("released", null),
    ]));
    const intents = log();

    // Scrubbed as soon as it is read, so nothing waits for a replay to make the record safe.
    expect(intents.pending.map((intent) => intent.lastProgress)).toEqual(["key=[REDACTED] daemon=[REDACTED]", "x".repeat(10_000), null]);
    const stored = readFileSync(join(dataDir, TERMINAL_INTENT_FILE), "utf8");
    expect(stored).not.toContain(agentKey);
    expect(stored).not.toContain(daemonToken);
    expect(stored).not.toContain("not-a-field-of-the-record");

    const sent: unknown[] = [];
    expect(await intents.flush(async (intent) => { sent.push(terminalIntentUpdates(intent)); })).toEqual([]);
    expect(sent).toEqual([
      { status: "failed", lastProgress: "key=[REDACTED] daemon=[REDACTED]" },
      { status: "completed", lastProgress: "x".repeat(10_000) },
      { status: "released", lastProgress: null },
    ]);
    expect(events.map((event) => event.level)).toEqual(["info", "info", "info"]);
  });

  it("reports when the first attempt itself meets an earlier terminal result", () => {
    const intents = log();
    intents.retain("daemon-session-1", "task-1", "completed", "done");
    // The API took the outcome as sent: nothing to report, nothing left to retry.
    expect(intents.delivered("daemon-session-1", { status: "completed" })).toBe(false);
    expect(intents.delivered("daemon-session-1", undefined)).toBe(false);
    expect(intents.pending).toEqual([]);
    expect(events).toEqual([]);

    intents.retain("daemon-session-2", "task-2", "completed", "done");
    expect(intents.delivered("daemon-session-2", { status: "lost" })).toBe(true);
    expect(intents.pending).toEqual([]);
    expect(messages("warn")).toEqual([
      "Session outcome not applied: session daemon-session-2 (task task-2) already ended lost on the API, so the recorded completed was dropped.",
    ]);
  });

  it("reports when the API kept an earlier terminal result instead of the recorded one", async () => {
    const intents = log();
    intents.retain("daemon-session-1", "task-1", "completed", "done");

    expect(await intents.flush(async () => ({ status: "lost" }))).toEqual([]);

    expect(intents.pending).toEqual([]);
    expect(messages("warn")).toEqual([
      "Session outcome not applied: session daemon-session-1 (task task-1) already ended lost on the API, so the recorded completed was dropped.",
    ]);
  });

  it("says a retry is on its way only while the outcome is still recorded", () => {
    const intents = log();
    expect(intents.unacknowledged("daemon-session-1")).toBe(false);

    intents.retain("daemon-session-1", "task-1", "completed", "done");
    expect(intents.unacknowledged("daemon-session-1")).toBe(true);
    expect(messages("warn")).toEqual([
      "Session outcome not acknowledged yet: completed for session daemon-session-1 (task task-1). " +
        "It is retried while the daemon runs and replayed at the next start.",
    ]);
  });

  it("hands back the same sanitized progress it records, for the first send", () => {
    const intents = log();
    const agentKey = "123e4567-e89b-12d3-a456-426614174000-0123456789abcdef0123456789abcdef";
    const executionToken = "11111111-2222-4333-8444-555555555555";

    const progress = intents.retain("daemon-session-1", "task-1", "failed", `key=${agentKey} token=${executionToken} ${"y".repeat(10_100)}`, executionToken);

    expect(progress).toHaveLength(10_000);
    expect(progress).toContain("key=[REDACTED] token=[REDACTED]");
    expect(intents.pending[0]!.lastProgress).toBe(progress);
    expect(intents.retain("daemon-session-2", "task-2", "completed", null)).toBeNull();
    expect(intents.retain("daemon-session-3", "task-3", "released")).toBeUndefined();
  });

  it("keeps credentials, the execution token and over-long progress out of the record", () => {
    const agentKey = "123e4567-e89b-12d3-a456-426614174000-0123456789abcdef0123456789abcdef";
    const executionToken = "11111111-2222-4333-8444-555555555555";
    const intents = log();
    intents.retain("daemon-session-1", "task-1", "failed", `key=${agentKey} token=${executionToken} end`, executionToken);
    intents.retain("daemon-session-2", "task-2", "completed", "x".repeat(10_001));

    const [first, second] = file();
    expect(first!.lastProgress).toBe("key=[REDACTED] token=[REDACTED] end");
    expect(second!.lastProgress).toHaveLength(10_000);
    expect(Object.keys(first!).sort()).toEqual(["lastProgress", "recordedAt", "sessionId", "status", "taskId"]);
  });

  it("replays the payload the first attempt sent, and never clears progress an outcome does not carry", () => {
    expect(terminalIntentUpdates(recorded())).toEqual({ status: "completed", lastProgress: "done" });
    expect(terminalIntentUpdates(recorded("completed", null))).toEqual({ status: "completed", lastProgress: null });
    const { lastProgress: _omitted, ...release } = recorded("released");
    expect(terminalIntentUpdates(release)).toEqual({ status: "released" });
  });
});
