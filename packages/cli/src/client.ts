import { createApiClient, getOrcyConfig, type ReplayPolicy } from "@orcy/shared";

const config = getOrcyConfig();
const client = createApiClient({ baseUrl: config.apiUrl, replayPolicy: "safe-methods" });

function withAuth(headers?: Record<string, string>): Record<string, string> {
  const h = { ...headers };
  if (config.apiKey) h["X-Agent-API-Key"] = config.apiKey;
  return h;
}

/** Thin HTTP client for the daemon REST API; used by every CLI subcommand. */
export const api = {
  get: <T>(path: string) => client.get<T>(path, withAuth()),
  post: <T>(path: string, body?: unknown, replayPolicy?: ReplayPolicy) =>
    client.request<T>("POST", path, { body, headers: withAuth(), replayPolicy }),
  put: <T>(path: string, body?: unknown) => client.put<T>(path, body, withAuth()),
  patch: <T>(path: string, body?: unknown) => client.patch<T>(path, body, withAuth()),
  delete: <T>(path: string) => client.delete<T>(path, withAuth()),
};
