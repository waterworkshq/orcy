import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  ApiError,
  registerSessionExpirationRecovery,
  request,
  requestBlob,
  uploadFile,
} from "./transport.js";

const TOKEN = "test-jwt-token";

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  localStorage.setItem("orcy_token", TOKEN);
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

function jsonOk(body: unknown, status = 200) {
  return Promise.resolve({
    ok: true,
    status,
    statusText: "OK",
    json: () => Promise.resolve(body),
  });
}

function jsonErr(body: unknown, status: number, statusText = "Error") {
  return Promise.resolve({
    ok: false,
    status,
    statusText,
    json: () => Promise.resolve(body),
  });
}

describe("transport.request", () => {
  it("injects Authorization header when token is present", async () => {
    fetchMock.mockReturnValue(jsonOk({ ok: true }));

    await request("/ping");

    const opts = fetchMock.mock.calls[0][1];
    expect(opts.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
  });

  it("adds JSON Content-Type when a body is present", async () => {
    fetchMock.mockReturnValue(jsonOk({ ok: true }));

    await request("/ping", { method: "POST", body: JSON.stringify({ a: 1 }) });

    const opts = fetchMock.mock.calls[0][1];
    expect(opts.headers).toMatchObject({ "Content-Type": "application/json" });
  });

  it("does not add Content-Type when there is no body", async () => {
    fetchMock.mockReturnValue(jsonOk({ ok: true }));

    await request("/ping");

    const opts = fetchMock.mock.calls[0][1];
    expect(opts.headers).not.toHaveProperty("Content-Type");
  });

  it("prefixes /api for normal paths and leaves /sse paths untouched", async () => {
    fetchMock.mockReturnValue(jsonOk({ ok: true }));
    await request("/tasks");
    expect(fetchMock.mock.calls[0][0]).toBe("/api/tasks");

    fetchMock.mockReturnValue(jsonOk({ ok: true }));
    await request("/sse/presence/join");
    expect(fetchMock.mock.calls[1][0]).toBe("/sse/presence/join");
  });

  it("resolves {} on HTTP 204", async () => {
    const response = new Response(null, { status: 204 });
    const decodeJson = vi.spyOn(response, "json");
    fetchMock.mockResolvedValue(response);

    const result = await request("/thing", { method: "DELETE" });

    expect(result).toEqual({});
    expect(decodeJson).not.toHaveBeenCalled();
  });

  it("throws parsed error message on non-ok JSON response", async () => {
    fetchMock.mockReturnValue(jsonErr({ error: "nope" }, 400));

    await expect(request("/thing")).rejects.toThrow("nope");
  });

  it("falls back to HTTP <status> when error field is absent", async () => {
    fetchMock.mockReturnValue(jsonErr({}, 500));

    await expect(request("/thing")).rejects.toThrow("HTTP 500");
  });

  it("falls back to statusText when response body is not valid JSON", async () => {
    fetchMock.mockReturnValue(
      Promise.resolve({
        ok: false,
        status: 502,
        statusText: "Bad Gateway",
        json: () => Promise.reject(new Error("not JSON")),
      }),
    );

    await expect(request("/thing")).rejects.toThrow("Bad Gateway");
  });

});

describe("transport.requestBlob", () => {
  it("returns { blob, headers } from the response", async () => {
    const blob = new Blob(["data"]);
    const headers = new Headers({ "content-disposition": 'attachment; filename="f.bin"' });
    fetchMock.mockReturnValue(
      Promise.resolve({
        ok: true,
        status: 200,
        blob: () => Promise.resolve(blob),
        headers,
      }),
    );

    const result = await requestBlob("/attachments/1");

    expect(result.blob).toBe(blob);
    expect(result.headers).toBe(headers);
  });

  it("throws parsed error message on non-ok response", async () => {
    fetchMock.mockReturnValue(jsonErr({ error: "missing" }, 404));

    await expect(requestBlob("/attachments/1")).rejects.toThrow("missing");
  });

});

function stubUploadXhr(opts: {
  status?: number;
  statusText?: string;
  responseText?: string;
  fireOnSend?: "load" | "error" | "abort";
  fireProgress?: { loaded: number; total: number };
}) {
  const listeners: Record<string, EventListener> = {};
  const uploadListeners: Record<string, EventListener> = {};
  const instance = {
    status: opts.status ?? 200,
    statusText: opts.statusText ?? "",
    responseText: opts.responseText ?? "{}",
    open: vi.fn(),
    setRequestHeader: vi.fn(),
    upload: {
      addEventListener: (event: string, fn: EventListener) => {
        uploadListeners[event] = fn;
      },
    },
    addEventListener: (event: string, fn: EventListener) => {
      listeners[event] = fn;
    },
    send: vi.fn(() => {
      if (opts.fireProgress) {
        Promise.resolve().then(() =>
          uploadListeners.progress?.({
            lengthComputable: true,
            loaded: opts.fireProgress!.loaded,
            total: opts.fireProgress!.total,
          } as unknown as Event),
        );
      }
      const evt = opts.fireOnSend ?? "load";
      Promise.resolve().then(() => listeners[evt]?.({} as Event));
    }),
  };
  function MockXHR() {
    return instance;
  }
  vi.stubGlobal("XMLHttpRequest", MockXHR);
  return instance;
}

/**
 * Criterion → witness in this file (cross-file and documentation rows live in the PR body):
 * #631 status and readable message survive a null error body → "request preserves status, message and body for null body"
 * #631 status and readable message survive an empty error string → "request preserves status, message and body for empty error \"\""
 * #631 status and readable message survive a blank error string → "request preserves status, message and body for blank error \"   \""
 * #631 status and readable message survive an object-valued error → "request preserves status, message and body for object error"
 * #631 status and readable message survive malformed JSON → "request preserves status, message and body for invalid JSON"
 * #631 a readable statusText is preferred over the status fallback → "request preserves status, message and body for invalid JSON with statusText"
 * #631 a structured 403 keeps its message, status and body → "request preserves status, message and body for structured 403"
 * #786 a qualifying 401 retires the session through the registered recovery → "notifies recovery once for active-session 401 TOKEN_EXPIRED across request, requestBlob, and uploadFile"
 */

/**
 * One table of malformed error bodies, run through all three shared helpers.
 * Each row pins the HTTP status, the readable message, and the preserved body.
 */
interface ErrorBodyCase {
  label: string;
  status: number;
  /** Parsed body the helper must preserve; undefined means the body is not JSON. */
  body: unknown;
  /** Raw response text the helper receives. */
  raw: string;
  /** statusText the helper sees; undefined means it is empty. */
  statusText?: string;
  message: string;
}

const ERROR_BODY_CASES: ErrorBodyCase[] = [
  { label: "null body", status: 502, body: null, raw: "null", message: "HTTP 502" },
  { label: 'empty error ""', status: 502, body: { error: "" }, raw: '{"error":""}', message: "HTTP 502" },
  { label: 'blank error "   "', status: 502, body: { error: "   " }, raw: '{"error":"   "}', message: "HTTP 502" },
  { label: "object error", status: 502, body: { error: { detail: "Synthetic error" } }, raw: '{"error":{"detail":"Synthetic error"}}', message: "HTTP 502" },
  { label: "invalid JSON", status: 502, body: undefined, raw: "<html>bad gateway</html>", message: "HTTP 502" },
  { label: "invalid JSON with statusText", status: 502, body: undefined, raw: "<html>bad gateway</html>", statusText: "Bad Gateway", message: "Bad Gateway" },
  { label: "structured 403", status: 403, body: { error: "Forbidden resource", code: "FORBIDDEN" }, raw: '{"error":"Forbidden resource","code":"FORBIDDEN"}', message: "Forbidden resource" },
];

describe("transport error bodies", () => {
  it.each(ERROR_BODY_CASES)("request preserves status, message and body for $label", async (c) => {
    fetchMock.mockReturnValue(
      c.body === undefined
        ? Promise.resolve({ ok: false, status: c.status, statusText: c.statusText ?? "", json: () => Promise.reject(new SyntaxError("Unexpected token")) })
        : jsonErr(c.body, c.status),
    );

    const err = await request("/thing").catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(c.status);
    expect((err as ApiError).message).toBe(c.message);
    if (c.body !== undefined) expect((err as ApiError).body).toEqual(c.body);
  });

  it.each(ERROR_BODY_CASES)("requestBlob preserves status, message and body for $label", async (c) => {
    fetchMock.mockReturnValue(
      c.body === undefined
        ? Promise.resolve({ ok: false, status: c.status, statusText: c.statusText ?? "", json: () => Promise.reject(new SyntaxError("Unexpected token")) })
        : jsonErr(c.body, c.status),
    );

    const err = await requestBlob("/attachments/1").catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(c.status);
    expect((err as ApiError).message).toBe(c.message);
    if (c.body !== undefined) expect((err as ApiError).body).toEqual(c.body);
  });

  it.each(ERROR_BODY_CASES)("uploadFile preserves status, message and body for $label", async (c) => {
    stubUploadXhr({ status: c.status, statusText: c.statusText, responseText: c.raw });

    const err = await uploadFile("/attachments", new File(["x"], "f.txt")).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(c.status);
    expect((err as ApiError).message).toBe(c.message);
    if (c.body !== undefined) expect((err as ApiError).body).toEqual(c.body);
  });
});

describe("transport.uploadFile", () => {
  it("uploads via XHR with auth header and resolves parsed JSON", async () => {
    const xhr = stubUploadXhr({ status: 200, responseText: JSON.stringify({ id: "9" }) });

    const result = await uploadFile<{ id: string }>("/attachments", new File(["x"], "f.txt"));

    expect(xhr.open).toHaveBeenCalledWith("POST", "/api/attachments");
    expect(xhr.setRequestHeader).toHaveBeenCalledWith("Authorization", `Bearer ${TOKEN}`);
    expect(result).toEqual({ id: "9" });
  });

  it("rejects with body error on non-2xx", async () => {
    stubUploadXhr({ status: 403, responseText: JSON.stringify({ error: "forbidden" }) });

    await expect(uploadFile("/attachments", new File(["x"], "f.txt"))).rejects.toThrow("forbidden");
  });

  it("rejects with 'Upload failed' on error event", async () => {
    stubUploadXhr({ status: 0, fireOnSend: "error" });

    await expect(uploadFile("/attachments", new File(["x"], "f.txt"))).rejects.toThrow(
      "Upload failed",
    );
  });

  it("rejects with 'Upload aborted' on abort event", async () => {
    stubUploadXhr({ status: 0, fireOnSend: "abort" });

    await expect(uploadFile("/attachments", new File(["x"], "f.txt"))).rejects.toThrow(
      "Upload aborted",
    );
  });

  it("reports upload progress via onProgress callback", async () => {
    stubUploadXhr({
      status: 200,
      responseText: "{}",
      fireProgress: { loaded: 50, total: 100 },
    });

    const onProgress = vi.fn();
    await uploadFile("/attachments", new File(["x"], "f.txt"), onProgress);

    expect(onProgress).toHaveBeenCalledWith(50);
  });
});

describe("transport session expiration recovery seam", () => {
  it("notifies recovery once for active-session 401 TOKEN_EXPIRED across request, requestBlob, and uploadFile", async () => {
    // Retiring the session clears the credential, as the production logout
    // boundary does, so each helper is given a fresh session to retire.
    const retireSession = vi.fn(() => {
      localStorage.removeItem("orcy_token");
    });
    let active = true;
    const unregister = registerSessionExpirationRecovery({
      captureSession: () => {
        const wasActive = active;
        return () => wasActive && active;
      },
      retireSession,
    });

    try {
      fetchMock.mockReturnValue(jsonErr({ error: "Token expired", code: "TOKEN_EXPIRED" }, 401));
      await expect(request("/habitats")).rejects.toMatchObject({ status: 401 });
      expect(retireSession).toHaveBeenCalledTimes(1);

      localStorage.setItem("orcy_token", TOKEN);
      await expect(requestBlob("/attachments/1/download")).rejects.toMatchObject({ status: 401 });
      expect(retireSession).toHaveBeenCalledTimes(2);

      localStorage.setItem("orcy_token", TOKEN);
      stubUploadXhr({
        status: 401,
        responseText: JSON.stringify({ error: "Session expired. Sign in again.", code: "TOKEN_EXPIRED" }),
      });
      await expect(uploadFile("/attachments", new File(["x"], "f.txt"))).rejects.toMatchObject({
        status: 401,
      });
      expect(retireSession).toHaveBeenCalledTimes(3);

      // Inactive originating session must not retire across request, requestBlob, or uploadFile
      retireSession.mockClear();
      active = false;
      localStorage.setItem("orcy_token", TOKEN);
      fetchMock.mockReturnValue(jsonErr({ error: "Token expired", code: "TOKEN_EXPIRED" }, 401));
      await expect(request("/habitats")).rejects.toMatchObject({ status: 401 });
      await expect(requestBlob("/attachments/1/download")).rejects.toMatchObject({ status: 401 });
      stubUploadXhr({
        status: 401,
        responseText: JSON.stringify({ error: "Token expired", code: "TOKEN_EXPIRED" }),
      });
      await expect(uploadFile("/attachments", new File(["x"], "f.txt"))).rejects.toMatchObject({
        status: 401,
      });
      expect(retireSession).not.toHaveBeenCalled();

      // Missing token must not retire even when active
      active = true;
      localStorage.removeItem("orcy_token");
      await expect(request("/habitats")).rejects.toMatchObject({ status: 401 });
      expect(retireSession).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });
});
