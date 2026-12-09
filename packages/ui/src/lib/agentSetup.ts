import { normalizeAgentApiUrl } from "@orcy/shared";

declare const __ORCY_DEV_API_URL__: string | undefined;

const DEFAULT_FALLBACK_API_URL = "http://localhost:3000";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export { normalizeAgentApiUrl };

function isLoopbackOrigin(origin: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(origin).hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface ResolveAgentApiUrlOptions {
  responseApiUrl?: string | null;
  locationOrigin?: string | null;
  devApiUrl?: string | null;
}

/**
 * Resolves the reachable `ORCY_API_URL` for the mounted agent registration
 * bundle: explicit server override first, Vite dev API target on loopback dev
 * origins next, otherwise the current browser origin.
 */
export function resolveAgentApiUrl(options: ResolveAgentApiUrlOptions = {}): string {
  const explicit = normalizeAgentApiUrl(options.responseApiUrl);
  if (explicit) return explicit;

  const locationOrigin =
    options.locationOrigin !== undefined
      ? options.locationOrigin
      : typeof window !== "undefined"
        ? window.location.origin
        : null;
  const normalizedLocation = normalizeAgentApiUrl(locationOrigin);

  const devApiUrl =
    options.devApiUrl !== undefined
      ? options.devApiUrl
      : typeof __ORCY_DEV_API_URL__ === "string"
        ? __ORCY_DEV_API_URL__
        : null;
  const normalizedDev = normalizeAgentApiUrl(devApiUrl);
  if (normalizedDev && (!normalizedLocation || isLoopbackOrigin(normalizedLocation))) {
    return normalizedDev;
  }

  if (normalizedLocation) return normalizedLocation;

  return DEFAULT_FALLBACK_API_URL;
}

/** Formats the `.env.orcy` credential bundle shared across display, copy, and download. */
export function buildAgentEnvConfig({
  apiUrl,
  agentId,
  apiKey,
}: {
  apiUrl: string;
  agentId: string;
  apiKey: string;
}): string {
  return `ORCY_API_URL=${apiUrl}\nORCY_AGENT_ID=${agentId}\nORCY_API_KEY=${apiKey}`;
}
