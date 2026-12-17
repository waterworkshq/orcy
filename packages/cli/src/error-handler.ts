import { writeSync } from "node:fs";
import { ApiClientError } from "@orcy/shared";

function formatUncertainWrite(err: unknown): string | undefined {
  if (!(err instanceof ApiClientError) || !err.outcomeUncertain) return undefined;

  const guidance = "The write outcome is uncertain. Check Orcy for the result before retrying.";
  if (err.status === 408) {
    return `Client error: ${err.message.slice("API 408: ".length)}\n${guidance}`;
  }
  if (err.status >= 500) {
    return `Server error (HTTP ${err.status}). Check the Orcy server logs.\n${guidance}`;
  }
  const transport = err.message === "API 0: fetch failed"
    ? "No response headers were received from the Orcy API."
    : "The Orcy API response body could not be read.";
  return `${transport}\n${guidance}`;
}

/** Reports an uncertain write and lets Node flush stderr before exiting. */
export function reportUncertainWrite(err: unknown): boolean {
  const message = formatUncertainWrite(err);
  if (message === undefined) return false;

  console.error(message);
  process.exitCode = 1;
  return true;
}

function formatError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);

  const msg = err.message;

  if (
    err.cause &&
    typeof err.cause === "object" &&
    err.cause !== null &&
    "code" in err.cause &&
    (err.cause as any).code === "ECONNREFUSED"
  ) {
    return "Cannot connect to the Orcy API. Is the server running?";
  }

  if (/fetch failed|ECONNREFUSED/i.test(msg)) {
    return "Cannot connect to the Orcy API. Is the server running?";
  }

  const apiMatch = msg.match(/^API (\d+):\s*(.*)/);
  if (apiMatch) {
    const status = Number(apiMatch[1]);
    const body = apiMatch[2];
    if (status === 401) return "Authentication failed. Check that ORCY_API_KEY is set correctly.";
    if (status === 403) return "Permission denied.";
    if (status === 404) return "Resource not found. Check the IDs you provided.";
    if (status >= 400 && status < 500) return `Client error: ${body || msg}`;
    if (status >= 500) return "Server error. Check the Orcy server logs.";
  }

  return msg;
}

type AsyncActionHandler = (...args: any[]) => Promise<void>;

/** Writes an already formatted failure line to stderr synchronously, then exits with status 1. */
export function writeFailureAndExit(message: string): never {
  const text = `${message}\n`;
  const buf = Buffer.from(text);
  // A pipe stderr is non-blocking once async I/O has run, so one write can
  // land partially with EAGAIN; retry until the whole line is out, but give
  // up after 2s without progress if the reader is wedged.
  const wait = new Int32Array(new SharedArrayBuffer(4));
  let offset = 0;
  let stallDeadline = Date.now() + 2_000;
  try {
    while (offset < buf.length) {
      if (Date.now() > stallDeadline) break;
      try {
        const written = offset === 0 ? writeSync(2, text) : writeSync(2, buf.subarray(offset));
        // A mocked writeSync may return nothing; treat that as fully written.
        offset += written ?? buf.length;
        if ((written ?? 1) > 0) stallDeadline = Date.now() + 2_000;
        if (written === 0) Atomics.wait(wait, 0, 0, 10);
      } catch (err) {
        if ((err as { code?: string }).code !== "EAGAIN") throw err;
        Atomics.wait(wait, 0, 0, 10);
      }
    }
  } catch {
    // stderr is closed or its reader is gone; still fail the command.
  }
  process.exit(1);
}

/** Global {@link Command}-level error handler; formats errors and exits with the right code. */
export function withErrorHandling<T extends AsyncActionHandler>(fn: T): T {
  return (async (...args: any[]) => {
    try {
      await fn(...args);
    } catch (err) {
      if (reportUncertainWrite(err)) return;
      writeFailureAndExit(formatError(err));
    }
  }) as T;
}
