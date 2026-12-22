/** Limit retries to safe HTTP methods, or declare this operation safe to replay. */
export type ReplayPolicy = "safe-methods" | "replay-safe";

/** Connection and retry configuration consumed by {@link createApiClient}. */
export interface ApiClientConfig {
  baseUrl: string;
  timeoutMs?: number;
  maxRetries?: number;
  baseDelay?: number;
  maxDelay?: number;
  /** Restrict automatic replay to safe methods by default. Omit for the legacy retry behavior. */
  replayPolicy?: "safe-methods";
  /** Override fetch's redirect handling for clients that send scoped credentials. */
  redirect?: RequestInit["redirect"];
}

/** Error thrown by {@link createApiClient} for non-2xx responses, request timeouts, and network failures. The `status` field is the HTTP status, or `0` for non-HTTP errors. */
export class ApiClientError extends Error {
  /** The destination may have applied a write that the client did not replay. */
  declare outcomeUncertain?: true;

  constructor(
    public status: number,
    message: string,
  ) {
    super(`API ${status}: ${message}`);
    this.name = "ApiClientError";
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY = 1_000;
const DEFAULT_MAX_DELAY = 30_000;
// Public text for a non-replayable request whose successful response body could not be read.
const UNREADABLE_BODY =
  "The Orcy API response body could not be read. The write outcome is uncertain. Check Orcy for the result before retrying.";

const CONNECT_FAILURE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function failedToConnect(cause: unknown): boolean {
  // Node may try multiple addresses. Every failure must establish that its
  // connection could not be made before we can rule out dispatch.
  const failures: unknown[] = cause instanceof AggregateError ? cause.errors : [cause];
  return failures.length > 0 && failures.every((failure) =>
    failure instanceof Error && "code" in failure && typeof failure.code === "string" &&
    CONNECT_FAILURE_CODES.has(failure.code),
  );
}

function isRetryable(err: unknown): boolean {
  if (err instanceof DOMException && err.name === "AbortError") return false;
  if (err instanceof TypeError && err.message.includes("fetch")) return true;
  if (err instanceof ApiClientError) {
    const status = err.status;
    if (status === 429 || status === 502 || status === 503) return true;
    if (status >= 400 && status < 500) return false;
    if (status >= 500) return true;
  }
  if (err instanceof Error && !(err instanceof ApiClientError)) return true;
  return false;
}

function getRetryDelay(
  attempt: number,
  baseDelay: number,
  maxDelay: number,
  response?: Response,
): number {
  if (response) {
    const retryAfter = response.headers.get("Retry-After");
    if (retryAfter) {
      const seconds = Number(retryAfter);
      if (!isNaN(seconds) && seconds > 0) return Math.min(seconds * 1000, maxDelay);
      const date = new Date(retryAfter);
      if (!isNaN(date.getTime())) {
        const diff = date.getTime() - Date.now();
        if (diff > 0) return Math.min(diff, maxDelay);
      }
    }
  }
  const delay = baseDelay * Math.pow(2, attempt);
  const jitter = delay * (0.5 + Math.random() * 0.5);
  return Math.min(jitter, maxDelay);
}

/** Optional body and headers passed to a single {@link ApiClient} request. */
export interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  /** Use `replay-safe` for verified reads or writes whose destination enforces keyed replay. */
  replayPolicy?: ReplayPolicy;
}

/** HTTP client surface returned by {@link createApiClient}. Exposes typed convenience methods (get, post, put, patch, delete) that wrap a generic `request` call. */
export interface ApiClient {
  request<T>(method: string, path: string, options?: RequestOptions): Promise<T>;
  get<T>(path: string, headers?: Record<string, string>): Promise<T>;
  post<T>(path: string, body?: unknown, headers?: Record<string, string>): Promise<T>;
  put<T>(path: string, body?: unknown, headers?: Record<string, string>): Promise<T>;
  patch<T>(path: string, body?: unknown, headers?: Record<string, string>): Promise<T>;
  delete<T>(path: string, headers?: Record<string, string>): Promise<T>;
}

/** Builds an {@link ApiClient} backed by `fetch` with an attempt deadline and policy-controlled retry on transient failures (429, 5xx, network errors). */
export function createApiClient(config: ApiClientConfig): ApiClient {
  const {
    baseUrl,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRetries = DEFAULT_MAX_RETRIES,
    baseDelay = DEFAULT_BASE_DELAY,
    maxDelay = DEFAULT_MAX_DELAY,
    replayPolicy: defaultReplayPolicy,
    redirect,
  } = config;

  const base = baseUrl.replace(/\/$/, "");

  async function request<T>(method: string, path: string, options?: RequestOptions): Promise<T> {
    const url = `${base}${path}`;
    const policy = options?.replayPolicy ?? defaultReplayPolicy;
    const canReplay = policy !== "safe-methods" || /^(GET|HEAD|OPTIONS)$/i.test(method);
    const requestOptions = policy === "replay-safe"
      ? { body: options?.body, headers: { ...options?.headers } }
      : options;
    let body: string | undefined;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const headers: Record<string, string> = {
        ...requestOptions?.headers,
      };
      if (requestOptions?.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      let fetchStarted = false;

      try {
        if (attempt === 0 || policy !== "replay-safe") {
          body = requestOptions?.body !== undefined ? JSON.stringify(requestOptions.body) : undefined;
        }
        fetchStarted = true;
        const response = await fetch(url, {
          method,
          headers,
          body,
          redirect,
          signal: controller.signal,
        });

        if (!response.ok) {
          const errorText = await response.text().catch(() => "");
          const error = new ApiClientError(response.status, errorText || response.statusText);
          if (!canReplay && response.status >= 500) error.outcomeUncertain = true;
          if (canReplay && attempt < maxRetries && isRetryable(error)) {
            const delay = getRetryDelay(attempt, baseDelay, maxDelay, response);
            clearTimeout(timeoutId);
            await new Promise((resolve) => setTimeout(resolve, delay));
            lastError = error;
            continue;
          }
          throw error;
        }

        if (response.status === 204 || response.headers.get("content-length") === "0") {
          return undefined as T;
        }
        try {
          return (await response.json()) as T;
        } catch (err) {
          // Preserve the existing body-error behavior; only the attempt's own
          // deadline should enter the timeout handler (and never replay a write).
          if (controller.signal.aborted && err instanceof DOMException && err.name === "AbortError") {
            throw err;
          }
          if (!canReplay) {
            // The write received a successful status, but its body could not be read.
            // The raw error may quote the body, so it stays on `cause`.
            const error = new ApiClientError(0, UNREADABLE_BODY);
            error.cause = err;
            error.outcomeUncertain = true;
            throw error;
          }
          return Promise.reject(err);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          const error = new ApiClientError(
            408,
            `Request to ${path} timed out after ${timeoutMs}ms`,
          );
          if (!canReplay && fetchStarted && controller.signal.aborted) error.outcomeUncertain = true;
          throw error;
        }
        if (err instanceof ApiClientError) {
          throw err;
        }
        // A replay-safe request needs a serialized first attempt to replay.
        if (
          canReplay && (fetchStarted || policy !== "replay-safe") &&
          attempt < maxRetries && isRetryable(err)
        ) {
          const delay = getRetryDelay(attempt, baseDelay, maxDelay);
          clearTimeout(timeoutId);
          await new Promise((resolve) => setTimeout(resolve, delay));
          lastError = err;
          continue;
        }
        if (err instanceof Error) {
          const wrapped = new ApiClientError(0, err.message);
          wrapped.cause = err;
          if (
            !canReplay && fetchStarted && err instanceof TypeError && err.message === "fetch failed" &&
            !failedToConnect(err.cause)
          ) {
            wrapped.outcomeUncertain = true;
          }
          throw wrapped;
        }
        throw err;
      } finally {
        clearTimeout(timeoutId);
      }
    }
    if (lastError instanceof ApiClientError) {
      throw lastError;
    }
    if (lastError instanceof Error) {
      const wrapped = new ApiClientError(0, lastError.message);
      wrapped.cause = lastError;
      throw wrapped;
    }
    throw lastError;
  }

  return {
    request,
    get: <T>(path: string, headers?: Record<string, string>) =>
      request<T>("GET", path, { headers }),
    post: <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
      request<T>("POST", path, { body, headers }),
    put: <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
      request<T>("PUT", path, { body, headers }),
    patch: <T>(path: string, body?: unknown, headers?: Record<string, string>) =>
      request<T>("PATCH", path, { body, headers }),
    delete: <T>(path: string, headers?: Record<string, string>) =>
      request<T>("DELETE", path, { headers }),
  };
}
