/**
 * Dependency-free validation primitives for declared System Plugin HTTP routes
 * (ADR-0050). Separated from `pluginHttpRoutes.ts` so `contributionAdapters.ts`
 * can validate route declarations without pulling in Fastify route mounting or
 * HTTP rate-limit middleware (which closes an import cycle into `pluginManager`).
 */
import type { PluginModule } from "./types.js";

/** Methods a `customHttpRoute` declaration may use. Mirrors the shared union. */
const SUPPORTED_METHODS = new Set(["GET", "POST", "PATCH", "DELETE"]);

/**
 * Identifier grammar shared by `routeId` and the mounted `pluginId` segment:
 * starts alphanumeric, then alphanumerics plus `.` `_` `-` (≤100 chars). No
 * slashes, colons, spaces, or percent-encoding — a safe handler-map key and a
 * safe single URL path segment.
 */
const ID_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/**
 * Path grammar for declared routes: starts `/`, every segment non-empty and
 * built from URL-unreserved characters only. Static segments — no `:params`,
 * no `*` wildcards, no trailing slash, no `.`/`..` traversal, no percent
 * escapes, no query or fragment. Validation makes the declared form canonical,
 * so normalization is identity and duplicate detection cannot be evaded by
 * path-case/trailing-slash variants (the documented hole in the superseded
 * collision-only registry).
 */
const RELATIVE_PATH_PATTERN = /^\/[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/;

/** Normalized method of a declared route. */
export type PluginHttpMethod = "GET" | "POST" | "PATCH" | "DELETE";

/** Uppercases a declared method; `null` when it is not one of the four supported. */
export function normalizePluginRouteMethod(method: unknown): PluginHttpMethod | null {
  if (typeof method !== "string" || method.length === 0) return null;
  const upper = method.toUpperCase();
  return SUPPORTED_METHODS.has(upper) ? (upper as PluginHttpMethod) : null;
}

/** Validates a declared relative path; returns it unchanged (canonical by grammar) or `null`. */
export function validatePluginRoutePath(path: unknown): string | null {
  if (typeof path !== "string" || !RELATIVE_PATH_PATTERN.test(path)) return null;
  // The character grammar alone admits "." and ".." (both build from allowed
  // characters) — reject them explicitly: a declared path must never mount
  // outside the plugin namespace.
  for (const segment of path.split("/")) {
    if (segment === "." || segment === "..") return null;
  }
  return path;
}

/** Validates a `routeId` (or the mounted `pluginId` segment); `null` when malformed. */
export function validatePluginRouteId(id: unknown): string | null {
  return typeof id === "string" && ID_SEGMENT_PATTERN.test(id) ? id : null;
}

/**
 * Breaking plugin-SDK contract (ADR-0050): the unrestricted callback is gone
 * from the {@link PluginModule} type, so the legacy field is read
 * structurally. Reject loudly with the migration path rather than silently
 * mounting nothing. Shared by the adapter's `orphanCheck` (earliest rejection)
 * and `validatePluginHttpRouteDeclarations` (plugins without route
 * declarations still fail on the dead export).
 */
export function legacyRouteHandlersFault(mod: PluginModule): string | null {
  const legacy = (mod as { routeHandlers?: unknown }).routeHandlers;
  if (legacy === undefined) return null;
  return (
    "module.routeHandlers is no longer supported (core-owned plugin HTTP routes, ADR-0050); " +
    "declare customHttpRoute contributions with routeId and export httpHandlers keyed by routeId"
  );
}
