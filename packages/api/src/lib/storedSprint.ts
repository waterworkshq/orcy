import { storedDeadlineEpochMs } from "./storedDeadline.js";

/**
 * Drop trailing parenthetical time-zone comments such as `(India Standard
 * Time)`, which `Date.toString` and RFC-adjacent forms append after the
 * offset. The comment is a name, not an offset: removing it keeps the
 * preceding offset/zone in terminal position so it is still read, and leaves
 * an offsetless value offsetless.
 */
function withoutTrailingComments(value: string): string {
  let text = value.trim();
  while (text.endsWith(")")) {
    let depth = 0;
    let start = -1;
    for (let i = text.length - 1; i >= 0; i -= 1) {
      const char = text[i];
      if (char === ")") depth += 1;
      else if (char === "(") {
        depth -= 1;
        if (depth === 0) {
          start = i;
          break;
        }
      }
    }
    if (start === -1) break;
    text = text.slice(0, start).trim();
  }
  return text;
}

/**
 * True when the text ends in an explicit offset or a named zone. A
 * numeric suffix must be separated from the date or attached to the time.
 * In time-first text such as `10:00 06-16-2026`, the attached year is
 * part of the date even though a time appears earlier.
 */
function hasExplicitOffset(text: string): boolean {
  if (/(?:Z|(?:GMT|UTC)(?:[+-]\d{2}:?\d{2})?|[ECMP][SD]T)$/i.test(text)) return true;
  const numeric = /[+-]\d{1,2}(?::?\d{2})?$/.exec(text);
  if (!numeric) return false;
  const beforeOffset = text.slice(0, numeric.index);
  return (
    /\d{1,2}:\d{2}/.test(beforeOffset) &&
    /(?:\s|:\d{2}(?:\.\d+)?|\b[AP]M)$/i.test(beforeOffset)
  );
}

/**
 * Epoch milliseconds of a stored Sprint date, or null when it cannot
 * be read as an instant.
 *
 * The canonical stored shapes go through `storedDeadlineEpochMs` (the overdue
 * pass's parser: date-only and offsetless datetime text is UTC, an explicit
 * offset keeps its instant). The Sprint write path only requires
 * `Date.parse`, so the non-ISO values it also accepts are read here with the
 * same rule after trailing zone comments are removed: an explicit numeric
 * offset or a named zone `Date.parse` knows (GMT/UTC and the US zones) keeps
 * its instant, and offsetless text is read as UTC rather than the host's
 * local zone. Anything else is null.
 */
export function storedSprintEpochMs(value: string): number | null {
  // Date.parse accepts a lowercase separator, but the SQLite-shaped reader uses T.
  const normalized = value.replace(/^(\d{4}-\d{2}-\d{2})t(?=\d{2}:)/, "$1T");
  const canonical = storedDeadlineEpochMs(normalized);
  if (canonical !== null) return canonical;
  const text = withoutTrailingComments(normalized);
  if (text === "") return null;
  const parsed = Date.parse(hasExplicitOffset(text) ? text : `${text} UTC`);
  return Number.isNaN(parsed) ? null : parsed;
}
