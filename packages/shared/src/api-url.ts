/**
 * Normalizes a candidate Orcy API base URL for CLI/MCP `ORCY_API_URL` clients.
 * Accepts HTTP(S) origins (and optional reverse-proxy base paths) without
 * credentials, query strings, fragments, trailing slashes, or `/app` / `/api`
 * suffixes.
 */
export function normalizeAgentApiUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return null;
    }
    const pathname = parsed.pathname
      .replace(/\/+$/, "")
      .replace(/(?:\/(?:app|api))+$/i, "");
    return `${parsed.origin}${pathname}`;
  } catch {
    return null;
  }
}
