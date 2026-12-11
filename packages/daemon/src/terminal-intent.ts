import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
/** Bound on one delivery request and on one delivery pass — the startup recovery's deadlines. */
export const TERMINAL_INTENT_REQUEST_TIMEOUT_MS = 20_000;
export const TERMINAL_INTENT_PASS_TIMEOUT_MS = 60_000;
/** Gap between retries unless the daemon sets one. */
export const DEFAULT_TERMINAL_RETRY_INTERVAL_MS = 30_000;
/** The API refuses a longer `lastProgress`; a retry must never be refused for its length. */
const API_LAST_PROGRESS_LIMIT = 10_000;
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
  const { sessionId, taskId, status, lastProgress, recordedAt } = value as Partial<TerminalIntent>;
  return typeof sessionId === "string" &&
    sessionId.length > 0 &&
    typeof taskId === "string" &&
    TERMINAL_STATUSES.has(status as string) &&
    (lastProgress === undefined || lastProgress === null || typeof lastProgress === "string") &&
    typeof recordedAt === "string" &&
    Number.isFinite(Date.parse(recordedAt));
}

/** A 4xx the daemon can never deliver past. 401 and 429 are retried: bad credentials and a busy API can recover. */
function isFinalRefusal(error: unknown): boolean {
  const { status } = (error ?? {}) as { status?: unknown };
  return typeof status === "number" && status >= 400 && status < 500 && status !== 401 && status !== 429;
}

/** Removes the claim's execution token, which the adapter contract keeps out of every file. */
function scrub(progress: string, executionToken?: string): string {
  return executionToken ? progress.split(executionToken).join("[REDACTED]") : progress;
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
   * cannot be retried. The progress is kept free of credentials, including the
   * claim's `executionToken` should the worker have echoed it.
   */
  retain(
    sessionId: string,
    taskId: string,
    status: SessionStatus,
    lastProgress?: string | null,
    executionToken?: string,
  ): void {
    if (status === "starting" || status === "running") return;
    // A session's own earlier record is replaced, never duplicated.
    this.intents = this.intents.filter((intent) => intent.sessionId !== sessionId);
    const oldest = this.intents[0];
    if (this.intents.length >= MAX_TERMINAL_INTENTS && oldest) {
      this.giveUp(oldest, `only ${MAX_TERMINAL_INTENTS} outcomes are kept and a newer one arrived`);
    }
    const progress = lastProgress == null
      ? lastProgress
      : redact(scrub(lastProgress, executionToken)).slice(0, API_LAST_PROGRESS_LIMIT);
    const intent: TerminalIntent = {
      sessionId,
      taskId,
      status,
      recordedAt: new Date(this.now()).toISOString(),
      // Absent, not null, when the outcome carries no progress: its update must not clear what the row already has.
      ...(progress === undefined ? {} : { lastProgress: progress }),
    };
    this.intents = [...this.intents, intent];
    if (this.save(this.intents)) return;
    this.intents.pop();
    this.report(
      "error",
      `Session outcome unresolved: ${status} for session ${sessionId} (task ${taskId}) could not be recorded. ` +
        "It will be sent once and cannot be retried.",
    );
  }

  /** Forgets an outcome the API acknowledged. */
  discharge(sessionId: string): void {
    if (!this.intents.some((intent) => intent.sessionId === sessionId)) return;
    this.intents = this.intents.filter((intent) => intent.sessionId !== sessionId);
    this.save(this.intents);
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
    // Each removal below installs a new list, so this pass walks the list as it was when it began.
    for (const intent of this.intents) {
      // Its own first attempt may have settled it while an earlier request was in flight.
      if (!this.intents.includes(intent)) continue;
      if (this.now() - Date.parse(intent.recordedAt) >= TERMINAL_INTENT_RETENTION_MS) {
        this.giveUp(intent, `${RETENTION_HOURS} hours passed without an acknowledgement`);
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
      this.discharge(intent.sessionId);
      // First accepted wins: a status the API already ended the session with is kept, the recorded one is not applied.
      if (typeof receipt === "object" && receipt.status !== intent.status) {
        this.report(
          "warn",
          `Session outcome not applied: session ${intent.sessionId} (task ${intent.taskId}) already ended ` +
            `${receipt.status} on the API, so the recorded ${intent.status} was dropped.`,
        );
      } else {
        this.report(
          "info",
          `Session outcome acknowledged: ${intent.status} for session ${intent.sessionId} (task ${intent.taskId}).`,
        );
      }
    }
    return unacknowledged;
  }

  /** Forgets an outcome and says so. If the write fails it resurfaces at the next start and is given up again. */
  private giveUp(intent: TerminalIntent, why: string): void {
    this.intents = this.intents.filter((candidate) => candidate !== intent);
    this.save(this.intents);
    this.report(
      "error",
      `Session outcome unresolved: ${intent.status} for session ${intent.sessionId} (task ${intent.taskId}) ` +
        `was given up because ${why}. The session stays as the API has it until the API's own recovery settles it.`,
    );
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
    this.intents = entries.filter(isTerminalIntent);
    if (this.intents.length !== entries.length) {
      this.report(
        "error",
        `Session outcomes unresolved: ${entries.length - this.intents.length} unreadable entries in ${this.path} will not be retried.`,
      );
    }
    for (const intent of this.intents) {
      if (this.now() - Date.parse(intent.recordedAt) >= TERMINAL_INTENT_RETENTION_MS) {
        this.giveUp(intent, `${RETENTION_HOURS} hours passed without an acknowledgement`);
      }
    }
  }

  /** Writes the whole record through a temporary file, so an interrupted write cannot lose it. */
  private save(intents: TerminalIntent[]): boolean {
    const temporary = `${this.path}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(temporary, JSON.stringify(intents), { mode: 0o600 });
      renameSync(temporary, this.path);
      return true;
    } catch {
      try {
        rmSync(temporary, { force: true });
      } catch {}
      return false;
    }
  }

  private report(level: TerminalIntentEvent["level"], message: string): void {
    try {
      this.options.onEvent?.({ level, message });
    } catch {
      // A reporting sink must not break delivery.
    }
  }
}
