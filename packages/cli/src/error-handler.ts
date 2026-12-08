import { ApiClientError } from "@orcy/shared";

/** Formats an uncertain write for both wrapped commands and local catch handlers. */
export function formatUncertainWrite(err: unknown): string | undefined {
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

function formatError(err: unknown): string {
  const uncertain = formatUncertainWrite(err);
  if (uncertain !== undefined) return uncertain;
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

/** Global {@link Command}-level error handler; formats errors and exits with the right code. */
export function withErrorHandling<T extends AsyncActionHandler>(fn: T): T {
  return (async (...args: any[]) => {
    try {
      await fn(...args);
    } catch (err) {
      console.error(formatError(err));
      process.exit(1);
    }
  }) as T;
}
