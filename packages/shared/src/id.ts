/** Strips the legacy `feat-` prefix from a task ID if present, returning the canonical ID. */
export function normalizeTaskId(id: string): string {
  return id.startsWith("feat-") ? id.slice(5) : id;
}

/** Encode a persisted Task ID as one URL path segment for the direct Task API.
 * Pass a stored ID, not an existing route spelling: the server strips one
 * `feat-` prefix. For example, `abc` becomes `feat-abc` and `feat-abc`
 * becomes `feat-feat-abc`.
 */
export function taskIdForUrl(storedId: string): string {
  return encodeURIComponent(`feat-${storedId}`);
}

/** Strips the legacy `feat-` prefix from a mission ID if present, returning the canonical ID. */
export function normalizeMissionId(id: string): string {
  return id.startsWith("feat-") ? id.slice(5) : id;
}
