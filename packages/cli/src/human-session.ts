import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ApiClientError, createApiClient, getOrcyConfig } from "@orcy/shared";
import { api } from "./client.js";

export function humanBaseUrl(): string {
  let url: URL;
  try {
    url = new URL(getOrcyConfig().apiUrl);
  } catch {
    throw new Error("Configure a valid ORCY_API_URL for human sign-in.");
  }

  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username || url.password || url.search || url.hash ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
  ) {
    throw new Error("Use HTTPS or loopback HTTP for ORCY_API_URL, without credentials, a query, or a fragment.");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function privateToCurrentUser(stat: { mode: number; uid: number }): boolean {
  return process.getuid === undefined || (stat.uid === process.getuid() && (stat.mode & 0o077) === 0);
}

function sessionPath(baseUrl: string, username: string, create = false): string {
  const home = homedir();
  const directory = join(home, ".orcy-human-sessions");
  const parent = statSync(home, { throwIfNoEntry: false });
  if (!parent?.isDirectory() ||
      (process.getuid && (parent.uid !== process.getuid() || (parent.mode & 0o022) !== 0))) {
    throw new Error("Orcy human sessions require a home directory writable only by its owner.");
  }
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });

  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || !privateToCurrentUser(stat))) {
    throw new Error("Orcy human sessions require a private, user-owned directory.");
  }

  const key = createHash("sha256").update(JSON.stringify([baseUrl, username])).digest("hex");
  return join(directory, key + ".json");
}

function decodeClaims(token: unknown, username: string): { token: string; expiresAt: number } | undefined {
  if (typeof token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) return undefined;
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as {
      iss?: unknown;
      username?: unknown;
      exp?: unknown;
    };
    if (claims.iss === "orcy" && claims.username === username &&
        typeof claims.exp === "number" && Number.isSafeInteger(claims.exp)) {
      return { token, expiresAt: claims.exp };
    }
  } catch {
    // A malformed JWT has no usable local session metadata.
  }
  return undefined;
}

function readToken(baseUrl: string, username: string): string {
  const path = sessionPath(baseUrl, username);
  let token: unknown;
  try {
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || !privateToCurrentUser(stat) || stat.size > 16_384) {
        throw new Error("Invalid session file");
      }
      token = JSON.parse(readFileSync(fd, "utf8"));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // JSON parse errors can include parts of a malformed credential file.
      // oxlint-disable-next-line eslint/preserve-caught-error
      throw new Error("Cannot read the private human session. Sign in again with `orcy auth login <username>`.");
    }
    throw new Error("No human session for this API and account. Run `orcy auth login <username>`.", { cause: error });
  }

  // The expiry and account check is local guidance. The API verifies the signature and current route policy.
  const session = decodeClaims(token, username);
  if (!session || session.expiresAt <= Date.now() / 1000) {
    throw new Error("Human session expired or invalid. Sign in again with `orcy auth login <username>`.");
  }
  return session.token;
}

function connect(baseUrl: string) {
  return createApiClient({ baseUrl, replayPolicy: "safe-methods", redirect: "manual" });
}

export async function signIn(username: string, password: string): Promise<void> {
  const baseUrl = humanBaseUrl();
  const path = sessionPath(baseUrl, username, true);
  let response: { token?: unknown } | undefined;
  try {
    response = await connect(baseUrl).post("/api/auth/login", { username, password });
  } catch (error) {
    const message = error instanceof ApiClientError && error.status === 401
      ? "Sign-in failed. Check your Orcy username and password."
      : "Sign-in failed. Check that the configured Orcy API is reachable.";
    // The response body may echo credential inputs.
    // oxlint-disable-next-line eslint/preserve-caught-error
    throw new Error(message);
  }
  const session = decodeClaims(response?.token, username);
  if (!session || session.expiresAt <= Date.now() / 1000) {
    throw new Error("The Orcy API did not return a valid human session for this account.");
  }

  const staging = path + "." + randomUUID();
  try {
    writeFileSync(staging, JSON.stringify(session.token), { flag: "wx", mode: 0o600 });
    renameSync(staging, path);
  } finally {
    rmSync(staging, { force: true });
  }
}

export function signOut(username: string): void {
  rmSync(sessionPath(humanBaseUrl(), username), { force: true });
}

export function humanApi(username: string) {
  const baseUrl = humanBaseUrl();
  const client = connect(baseUrl);

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = readToken(baseUrl, username);
    try {
      return await client.request<T>(method, path, {
        body,
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (error) {
      if (!(error instanceof ApiClientError)) {
        if (error instanceof SyntaxError && method !== "GET") {
          // The shared client only parses JSON after an accepted response.
          const unreadable = new ApiClientError(0, "The Orcy API returned an unreadable response.");
          unreadable.outcomeUncertain = true;
          throw unreadable;
        }
        // oxlint-disable-next-line eslint/preserve-caught-error -- JSON parse errors may echo response data.
        throw new Error("The Orcy API returned an unreadable response.");
      }
      if (error.status === 401) {
        // oxlint-disable-next-line eslint/preserve-caught-error -- The response may contain sensitive data.
        throw new Error("The Orcy API rejected the human session. Sign in again with `orcy auth login <username>`.");
      }
      // Human requests can carry sensitive inputs. Keep replay diagnostics but avoid response bodies.
      const message = error.status === 0 && error.message === "API 0: fetch failed"
        ? "fetch failed"
        : `Orcy API request failed (HTTP ${error.status}).`;
      const safeError = new ApiClientError(error.status, message);
      if (error.outcomeUncertain) safeError.outcomeUncertain = true;
      throw safeError;
    }
  }

  return {
    get: <T>(path: string) => request<T>("GET", path),
    post: <T>(path: string, body?: unknown) => request<T>("POST", path, body),
    patch: <T>(path: string, body: unknown) => request<T>("PATCH", path, body),
    delete: <T>(path: string) => request<T>("DELETE", path),
  };
}

/** The named human is explicit; commands with no account keep their existing agent client. */
export function operatorApi(username: string | undefined) {
  return username === undefined ? api : humanApi(username);
}
