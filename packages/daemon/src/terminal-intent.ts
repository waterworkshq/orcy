import { closeSync, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SESSION_STATUSES } from "@orcy/shared/types";
import type {
  SessionStatus,
  SessionUpdateReceipt,
  TerminalIntent,
  TerminalIntentEvent,
  TerminalIntentOptions,
} from "./types.js";
import { redact } from "./redact.js";

/** Name of the retained-outcome file, beside `credentials.json` in the daemon's data directory. */
export const TERMINAL_INTENT_FILE = "terminal-intents.json";
/** Outcomes kept at once. When the next one arrives, the oldest is given up. */
export const MAX_TERMINAL_INTENTS = 64;
/** How long an unacknowledged outcome is retried before it is given up. */
export const TERMINAL_INTENT_RETENTION_MS = 24 * 60 * 60 * 1000;
/** A small backward clock step must not drop an outcome that is still being retried. */
export const TERMINAL_INTENT_CLOCK_SKEW_MS = 5 * 60 * 1000;
/** Bound on one delivery request and on one delivery pass — the startup recovery's deadlines. */
export const TERMINAL_INTENT_REQUEST_TIMEOUT_MS = 20_000;
export const TERMINAL_INTENT_PASS_TIMEOUT_MS = 60_000;
/** Gap between retries unless the daemon sets one. */
export const DEFAULT_TERMINAL_RETRY_INTERVAL_MS = 30_000;
/** The API refuses a longer `lastProgress`; a retry must never be refused for its length. */
export const API_LAST_PROGRESS_LIMIT = 10_000;
const RETENTION_HOURS = TERMINAL_INTENT_RETENTION_MS / 60 / 60 / 1_000;

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(
  SESSION_STATUSES.filter((status) => status !== "starting" && status !== "running"),
);

/** Sends one retained outcome; resolves once the API accepted it. */
export type TerminalIntentDeliverer = (
  intent: TerminalIntent,
  signal?: AbortSignal,
) => Promise<SessionUpdateReceipt | void>;

/** The session update a retained outcome is delivered with: the payload its first attempt sent. */
export function terminalIntentUpdates(intent: TerminalIntent): Record<string, unknown> {
  return intent.lastProgress === undefined
    ? { status: intent.status }
    : { status: intent.status, lastProgress: intent.lastProgress };
}

function isTerminalIntent(value: unknown): value is TerminalIntent {
  if (value === null || typeof value !== "object") return false;
  const { sessionId, taskId, status, lastProgress, recordedAt } = value as Record<string, unknown>;
  return typeof sessionId === "string" &&
    sessionId.length > 0 &&
    typeof taskId === "string" &&
    typeof status === "string" &&
    TERMINAL_STATUSES.has(status) &&
    // A `null` is tolerated in a record this process did not write; it is dropped when the record is read.
    (lastProgress === undefined || lastProgress === null || typeof lastProgress === "string") &&
    typeof recordedAt === "string" &&
    Number.isFinite(Date.parse(recordedAt));
}

/** A 4xx the daemon can never deliver past. 401 and 429 are retried: bad credentials and a busy API can recover. */
function isFinalRefusal(error: unknown): boolean {
  const { status } = (error ?? {}) as { status?: unknown };
  return typeof status === "number" && status >= 400 && status < 500 && status !== 401 && status !== 429;
}

/**
 * Removes the claim's execution token, which the adapter contract keeps out of
 * every file. An id reads the same in any case, and a worker may echo it in
 * upper case, so it is matched in any case.
 */
function scrub(progress: string, executionToken?: string): string {
  if (!executionToken) return progress;
  return progress.replaceAll(new RegExp(executionToken.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "[REDACTED]");
}

/** The shape of an execution token — and of every other id a worker may print. */
const ID_SHAPE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Worker progress as stored and sent, wherever it is read: the session's
 * execution token removed, credentials redacted, and cut to the API's limit.
 * Captured once in `handleOutput` and again on the terminal path, so every
 * reader of the stored value gets the safe text.
 */
export function sanitizeProgress(progress: string, executionToken?: string): string {
  return redact(scrub(progress, executionToken)).slice(0, API_LAST_PROGRESS_LIMIT);
}

/**
 * The progress of an outcome as the daemon keeps and sends it: the claim's
 * execution token removed, credentials redacted, and no longer than the API
 * accepts. Every other id stays as the worker printed it. No text (`undefined`
 * or `null`) stays no text: the API refuses a `null`, and leaving the field out
 * keeps the progress the session row already has.
 */
function retainedProgress(
  lastProgress: string | null | undefined,
  executionToken?: string,
): string | undefined {
  return typeof lastProgress === "string" ? sanitizeProgress(lastProgress, executionToken) : undefined;
}

/**
 * The progress of a record read back from disk. That record no longer knows its
 * claim's execution token, and the token has the shape of every other id, so
 * there any id in that shape goes except the record's own task and session ids,
 * in any case — the ones a worker is told to print. Whatever else was an id is
 * lost from the progress text; a record this module wrote was already scrubbed
 * of its own token exactly.
 */
function replayedProgress(intent: TerminalIntent): string | undefined {
  const own = new Set([intent.taskId, intent.sessionId].map((id) => id.toLowerCase()));
  // Credentials before ids: an agent key starts with an id in the token's shape.
  return typeof intent.lastProgress === "string"
    ? redact(intent.lastProgress)
        .replace(ID_SHAPE, (id) => (own.has(id.toLowerCase()) ? id : "[REDACTED]"))
        .slice(0, API_LAST_PROGRESS_LIMIT)
    : undefined;
}

/** The record as this module keeps it: only the fields it needs, with its progress sanitized. */
function normalized(intent: TerminalIntent, lastProgress: string | undefined): TerminalIntent {
  const { sessionId, taskId, status, recordedAt } = intent;
  return { sessionId, taskId, status, recordedAt, ...(lastProgress === undefined ? {} : { lastProgress }) };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Terminal outcomes the standalone daemon still owes the API (#411).
 *
 * A session's terminal status is recorded before its first delivery, so one the
 * API does not acknowledge is retried and replayed at the next start instead of
 * being forgotten behind a healthy heartbeat. The record holds no credential.
 * It is bounded: at most {@link MAX_TERMINAL_INTENTS} outcomes, each kept for
 * {@link TERMINAL_INTENT_RETENTION_MS}. One that is given up is reported and
 * left to the API's own recovery.
 */
export class TerminalIntentLog {
  readonly retryIntervalMs: number;
  private readonly path: string;
  private readonly options: TerminalIntentOptions;
  private readonly now: () => number;
  private intents: TerminalIntent[] = [];
  private flushDepth = 0;
  private flushRemoved = false;

  constructor(dataDir: string, options: TerminalIntentOptions = {}, now: () => number = () => Date.now()) {
    this.options = options;
    this.path = join(dataDir, TERMINAL_INTENT_FILE);
    this.now = now;
    this.retryIntervalMs = options.retryIntervalMs ?? DEFAULT_TERMINAL_RETRY_INTERVAL_MS;
    this.load();
  }

  get pending(): readonly TerminalIntent[] {
    return this.intents;
  }

  /**
   * Records an outcome ahead of its first delivery. A record that cannot be
   * written is reported and skipped: the outcome is still sent once, it just
   * cannot be retried. Returns the progress to send first — the value the
   * record holds, with the claim's `executionToken` removed should the worker
   * have echoed it — so the first send and every retry carry the same text.
   */
  retain(
    sessionId: string,
    taskId: string,
    status: SessionStatus,
    lastProgress?: string | null,
    executionToken?: string,
  ): string | undefined {
    const progress = retainedProgress(lastProgress, executionToken);
    if (status === "starting" || status === "running") return progress;
    // A session's own earlier record is replaced, never duplicated.
    this.intents = this.intents.filter((intent) => intent.sessionId !== sessionId);
    const oldest = this.intents[0];
    if (this.intents.length >= MAX_TERMINAL_INTENTS && oldest) {
      this.giveUp(oldest, `only ${MAX_TERMINAL_INTENTS} outcomes are kept and a newer one arrived`);
    }
    const intent = normalized(
      { sessionId, taskId, status, recordedAt: new Date(this.now()).toISOString() },
      progress,
    );
    this.intents = [...this.intents, intent];
    if (this.publish()) return progress;
    this.intents.pop();
    this.report(
      "error",
      `Session outcome unresolved: ${status} for session ${sessionId} (task ${taskId}) could not be recorded. ` +
        "It will be sent once and cannot be retried.",
    );
    return progress;
  }

  /**
   * Forgets an outcome the API took. Returns, and reports, when the session had
   * already ended with a different terminal status: the first accepted result
   * is kept and the recorded one was not applied.
   */
  delivered(sessionId: string, receipt: SessionUpdateReceipt | void): boolean {
    const intent = this.intents.find((candidate) => candidate.sessionId === sessionId);
    if (!intent) return false;
    this.intents = this.intents.filter((candidate) => candidate !== intent);
    this.saveRemoval();
    // First accepted wins: a status the API already ended the session with is kept, the recorded one is not applied.
    if (typeof receipt !== "object" || receipt.status === intent.status) return false;
    this.report(
      "warn",
      `Session outcome not applied: session ${sessionId} (task ${intent.taskId}) already ended ` +
        `${receipt.status} on the API, so the recorded ${intent.status} was dropped.`,
    );
    return true;
  }

  /** Reports an outcome the API did not acknowledge. Returns whether anything is still recorded for the session. */
  unacknowledged(sessionId: string): boolean {
    const intent = this.intents.find((candidate) => candidate.sessionId === sessionId);
    if (!intent) return false;
    this.report(
      "warn",
      `Session outcome not acknowledged yet: ${intent.status} for session ${sessionId} (task ${intent.taskId}). ` +
        "It is retried while the daemon runs and replayed at the next start.",
    );
    return true;
  }

  /**
   * Delivers every retained outcome, one request at a time. Returns the sessions
   * the API has not acknowledged; each stays recorded for the next pass or the
   * next start.
   */
  async flush(deliver: TerminalIntentDeliverer): Promise<string[]> {
    const pass = AbortSignal.timeout(TERMINAL_INTENT_PASS_TIMEOUT_MS);
    const unacknowledged: string[] = [];
    this.flushDepth++;
    try {
      // Each removal below installs a new list, so this pass walks the list as it was when it began.
      for (const intent of this.intents) {
        // Its own first attempt may have settled it while an earlier request was in flight.
        if (!this.intents.includes(intent)) continue;
        const reason = this.giveUpReason(intent);
        if (reason) {
          this.giveUp(intent, reason);
          continue;
        }
        let receipt: SessionUpdateReceipt | void;
        try {
          receipt = await deliver(intent, AbortSignal.any([pass, AbortSignal.timeout(TERMINAL_INTENT_REQUEST_TIMEOUT_MS)]));
        } catch (error) {
          // The API will never take this outcome: keeping it would only lock the daemon out of starting.
          if (isFinalRefusal(error)) {
            this.giveUp(intent, `the API refused it with ${(error as { status: number }).status}`);
          } else {
            unacknowledged.push(intent.sessionId);
          }
          continue;
        }
        if (!this.delivered(intent.sessionId, receipt)) {
          this.report(
            "info",
            `Session outcome acknowledged: ${intent.status} for session ${intent.sessionId} (task ${intent.taskId}).`,
          );
        }
      }
    } finally {
      this.flushDepth--;
      if (this.flushDepth === 0 && this.flushRemoved) {
        // A failed write keeps the marker: the next pass retries the save instead of losing the removals.
        if (this.save(this.intents)) {
          this.flushRemoved = false;
        } else {
          this.report(
            "error",
            `Session outcome file ${this.path} could not be updated; outcomes acknowledged in this pass will be delivered again after a restart.`,
          );
        }
      }
    }
    return unacknowledged;
  }

  /** Why an outcome is given up now, or undefined while it may still be delivered. */
  private giveUpReason(intent: TerminalIntent): string | undefined {
    const now = this.now();
    const recorded = Date.parse(intent.recordedAt);
    if (recorded - now > TERMINAL_INTENT_CLOCK_SKEW_MS) return `its record is dated ${new Date(recorded).toISOString()}, more than ${TERMINAL_INTENT_CLOCK_SKEW_MS / 60_000} minutes after the daemon's clock (${new Date(now).toISOString()})`;
    if (now - recorded >= TERMINAL_INTENT_RETENTION_MS) return `${RETENTION_HOURS} hours passed without an acknowledgement`;
  }

  /** Forgets an outcome and says so. If the write fails it resurfaces at the next start and is given up again. */
  private giveUp(intent: TerminalIntent, why: string): void {
    this.intents = this.intents.filter((candidate) => candidate !== intent);
    this.saveRemoval();
    this.reportGivenUp(intent, why);
  }

  /** Reports an outcome given up now, in the same words wherever it is given up. */
  private reportGivenUp(intent: TerminalIntent, why: string): void {
    this.report(
      "error",
      `Session outcome unresolved: ${intent.status} for session ${intent.sessionId} (task ${intent.taskId}) ` +
        `was given up because ${why}. The session stays as the API has it until the API's own recovery settles it.`,
    );
  }

  /** Saves the list now. A successful write settles any marker a failed pass-end write left set. */
  private publish(): boolean {
    const saved = this.save(this.intents);
    if (saved) this.flushRemoved = false;
    return saved;
  }

  /** Saves a removal at once, unless a flush pass is running: the pass saves the list as it stands once, at its end. */
  private saveRemoval(): void {
    if (this.flushDepth > 0) {
      this.flushRemoved = true;
      return;
    }
    this.publish();
  }

  private load(): void {
    if (!existsSync(this.path)) return;
    let entries: unknown;
    try {
      entries = JSON.parse(readFileSync(this.path, "utf8"));
      if (!Array.isArray(entries)) throw new Error("not a list");
    } catch (error) {
      this.report(
        "error",
        `Session outcomes unresolved: ${this.path} could not be read (${describe(error)}). ` +
          "None of its recorded outcomes will be retried.",
      );
      return;
    }
    const loaded = entries.filter(isTerminalIntent);
    if (loaded.length !== entries.length) {
      this.report(
        "error",
        `Session outcomes unresolved: ${entries.length - loaded.length} unreadable entries in ${this.path} will not be retried.`,
      );
    }
    // Whatever wrote the file, what is replayed from it is redacted and capped, and loses every id in the token's shape.
    this.intents = loaded.map((intent) => normalized(intent, replayedProgress(intent)));
    if (JSON.stringify(this.intents) !== JSON.stringify(loaded)) this.save(this.intents);
    const givenUp: TerminalIntent[] = [];
    for (const intent of this.intents) {
      const reason = this.giveUpReason(intent);
      if (!reason) continue;
      givenUp.push(intent);
      this.reportGivenUp(intent, reason);
    }
    if (givenUp.length > 0) {
      this.intents = this.intents.filter((intent) => !givenUp.includes(intent));
      this.saveRemoval();
    }
  }

  /** Writes the whole record through a temporary file, forcing its mode and flushing it before publishing it, then flushes its directory. */
  private save(intents: TerminalIntent[]): boolean {
    const temporary = `${this.path}.${process.pid}.tmp`;
    const dir = dirname(this.path);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify(intents), { mode: 0o600 });
      const fd = openSync(temporary, "r+");
      try {
        fchmodSync(fd, 0o600);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.path);
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {}
      return false;
    }
    if (process.platform === "win32") return true;
    let dirFd: number | undefined;
    try {
      dirFd = openSync(dir, "r");
      fsyncSync(dirFd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EINVAL" && code !== "ENOSYS" && code !== "ENOTSUP") {
        this.report(
          "warn",
          `Session outcome file ${this.path} was written, but its directory entry may not survive a crash (${code ?? describe(error)}).`,
        );
      }
    } finally {
      if (dirFd !== undefined) {
        try {
          closeSync(dirFd);
        } catch {}
      }
    }
    return true;
  }

  private report(level: TerminalIntentEvent["level"], message: string): void {
    try {
      this.options.onEvent?.({ level, message });
    } catch {
      // A reporting sink must not break delivery.
    }
  }
}
