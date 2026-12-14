/**
 * Transport seam — shared HTTP helpers used by the API client and (in Phase 2)
 * by per-domain modules. Owns auth-header injection, JSON content-type defaults,
 * base-path prefixing, error parsing, blob downloads, and XHR uploads.
 */
export type RequestOptions = RequestInit;

const BASE = "/api";

/**
 * Error thrown when the server returns a non-2xx response. Carries the HTTP
 * status so callers (e.g. react-query retry predicates) can branch on it
 * without resorting to `error: any`.
 *
 * Also carries the parsed response body (when available) so callers handling
 * structured error envelopes — e.g. the v3 habitat-import routes' closed
 * union (`rejected_preflight` / `vetoed` / `guard_mismatch` / etc. on 4xx
 * + 409 + 404) — can recover the typed outcome from the throw site instead
 * of losing it to a generic `error: any` escape hatch.
 *
 * The `body` field is OPTIONAL and ADDITIVE — every existing caller that
 * only reads `message` + `status` is unaffected. New callers branch on
 * `error instanceof ApiError && error.body && "outcome" in error.body` to
 * route to structured-error handling.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly body?: unknown;
  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

export interface SessionExpirationRecovery {
  /** Capture a liveness predicate bound to the currently active session. */
  captureSession: () => () => boolean;
  /** Retire the current session through the account-session logout boundary. */
  retireSession: () => void;
}

let sessionExpirationRecovery: SessionExpirationRecovery | null = null;

/**
 * Register the active account-session recovery seam without introducing an
 * import cycle from the transport module to React session state.
 */
export function registerSessionExpirationRecovery(
  recovery: SessionExpirationRecovery | null,
): () => void {
  sessionExpirationRecovery = recovery;
  return () => {
    if (sessionExpirationRecovery === recovery) {
      sessionExpirationRecovery = null;
    }
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractErrorMessage(body: unknown, status: number): string {
  if (isPlainRecord(body) && typeof body.error === "string" && body.error.trim().length > 0) {
    return body.error;
  }
  return `HTTP ${status}`;
}

/**
 * Return true when an error represents an HTTP 401 whose parsed body carries
 * `code: "TOKEN_EXPIRED"` (natural JWT expiry or revoked session version).
 */
export function isTokenExpiredError(error: unknown): error is ApiError {
  return (
    error instanceof ApiError &&
    error.status === 401 &&
    isPlainRecord(error.body) &&
    error.body.code === "TOKEN_EXPIRED"
  );
}

async function buildResponseApiError(res: Response): Promise<ApiError> {
  try {
    const body: unknown = await res.json();
    return new ApiError(extractErrorMessage(body, res.status), res.status, body);
  } catch {
    const fallback =
      typeof res.statusText === "string" && res.statusText.trim().length > 0
        ? res.statusText
        : `HTTP ${res.status}`;
    return new ApiError(fallback, res.status);
  }
}

function buildXhrApiError(xhr: XMLHttpRequest): ApiError {
  try {
    const body: unknown = JSON.parse(xhr.responseText);
    return new ApiError(extractErrorMessage(body, xhr.status), xhr.status, body);
  } catch {
    const fallback =
      typeof xhr.statusText === "string" && xhr.statusText.trim().length > 0
        ? xhr.statusText
        : `HTTP ${xhr.status}`;
    return new ApiError(fallback, xhr.status);
  }
}

function captureOriginatingSession(token: string | null): (() => boolean) | undefined {
  if (!token) return undefined;
  return sessionExpirationRecovery?.captureSession();
}

function handleSessionExpiration(
  error: ApiError,
  isOriginatingSessionActive: (() => boolean) | undefined,
): void {
  if (isTokenExpiredError(error) && isOriginatingSessionActive?.()) {
    sessionExpirationRecovery?.retireSession();
  }
}

function getToken(): string | null {
  return localStorage.getItem("orcy_token");
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getToken();
  const isOriginatingSessionActive = captureOriginatingSession(token);
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string>),
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  if (options.body && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(`${path.startsWith("/sse") ? "" : BASE}${path}`, {
    ...options,
    headers,
  });

  if (!res.ok) {
    const error = await buildResponseApiError(res);
    handleSessionExpiration(error, isOriginatingSessionActive);
    throw error;
  }

  if (res.status === 204) return {} as T;
  return res.json() as Promise<T>;
}

async function requestBlob(
  path: string,
  options: RequestInit = {},
): Promise<{ blob: Blob; headers: Headers }> {
  const token = getToken();
  const isOriginatingSessionActive = captureOriginatingSession(token);
  const headers: Record<string, string> = {
    ...(options.headers as Record<string, string>),
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers,
  });

  if (!res.ok) {
    const error = await buildResponseApiError(res);
    handleSessionExpiration(error, isOriginatingSessionActive);
    throw error;
  }

  const blob = await res.blob();
  return { blob, headers: res.headers };
}

async function uploadFile<T>(
  path: string,
  file: File,
  onProgress?: (percent: number) => void,
): Promise<T> {
  const token = getToken();
  const isOriginatingSessionActive = captureOriginatingSession(token);
  return new Promise<T>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${BASE}${path}`);
    if (token) {
      xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    }

    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable && onProgress) {
        onProgress(Math.round((e.loaded / e.total) * 100));
      }
    });

    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as T);
        } catch {
          resolve({} as T);
        }
      } else {
        const error = buildXhrApiError(xhr);
        handleSessionExpiration(error, isOriginatingSessionActive);
        reject(error);
      }
    });

    xhr.addEventListener("error", () => reject(new Error("Upload failed")));
    xhr.addEventListener("abort", () => reject(new Error("Upload aborted")));

    const formData = new FormData();
    formData.append("file", file);
    xhr.send(formData);
  });
}

export { request, requestBlob, uploadFile };
