import { createHash } from "node:crypto";

/**
 * Canonical stable stringify — recursively sorts object keys so digests are
 * deterministic regardless of property-enumeration order. The output is NOT
 * valid JSON (the implementation uses minimal separators for determinism).
 */
export function canonicalStableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map(canonicalStableStringify).join(",") + "]";
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).toSorted();
  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + canonicalStableStringify(obj[k])).join(",") +
    "}"
  );
}

/** SHA-256 over the canonical form of a parsed value. */
export function digestCanonicalValue(value: unknown): string {
  return createHash("sha256").update(canonicalStableStringify(value)).digest("hex");
}
