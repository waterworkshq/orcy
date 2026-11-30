/**
 * Local E2E endpoint resolution shared by every local test surface: the
 * Playwright server configuration (`playwright.config.ts`) and the Vite
 * dev/preview proxies (`vite.config.ts`).
 *
 * One precedence chain, everywhere: an integer `PORT` selects the API port,
 * otherwise the default 3000 applies. `run-e2e.js` resolves `--api-port` /
 * `PORT` first and exports the selected value as `PORT` for the whole run, so
 * API startup, health readiness and browser/proxied traffic cannot drift
 * apart. Keep this module side-effect free — configs import it at evaluation
 * time and must not boot anything.
 */

export const DEFAULT_API_PORT = 3000;
export const API_HOST = "127.0.0.1";

/**
 * Parse a candidate port. Non-integers and out-of-range values are treated as
 * "not supplied" rather than coerced into a wrong endpoint; the caller falls
 * through the precedence chain to the default.
 */
export function parseApiPort(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return undefined;
  const port = Number(text);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

/** The API port selected for this process: `PORT` when valid, else the default. */
export function resolveApiPort(env: Record<string, string | undefined> = process.env): number {
  return parseApiPort(env.PORT) ?? DEFAULT_API_PORT;
}

/** Loopback origin for the selected API port (health readiness + proxy target). */
export function apiOrigin(port: number): string {
  return `http://${API_HOST}:${port}`;
}
