import { storedDeadlineEpochMs } from "./storedDeadline.js";

/**
 * Ignore parenthetical text when looking for a zone. A comment can appear
 * between the time and date or contain nested parentheses.
 */
function withoutComments(value: string): string {
  if (!value.includes("(")) return value.trim();

  let depth = 0;
  let text = "";
  for (const char of value) {
    if (char === "(") {
      if (depth === 0) text += " ";
      depth++;
    } else if (char === ")" && depth > 0) {
      depth--;
    } else if (depth === 0) {
      text += char;
    }
  }
  return text.trim();
}

/**
 * Recognize legacy zone tokens for the fallback; Date.parse validates the
 * original spelling and resolves its explicit offset. Zone names can appear
 * around the clock time, including with an attached numeric offset. V8 ignores
 * a leading zone name before it has read a number.
 *
 * A bare numeric offset can follow the clock or be a separate token later.
 * A date component such as the year in `10:00 06-16-2026` is neither.
 */
function hasExplicitOffset(text: string): boolean {
  const firstNumber = text.search(/\d/);
  if (firstNumber === -1) return false;
  if (/(?:^|[^a-z])(?:GMT|UTC?|[ECMP][SD]T|Z)(?![a-z])/i.test(text.slice(firstNumber))) {
    return true;
  }

  const time = /\d{1,2}:\d{1,2}/.exec(text);
  const numericOffset = /(?:[\s,]|:\d{1,2}(?:\.\d+)?|\b[AP]M)[+-]\d{1,4}(?::\d{1,2})?(?=$|[\s,])/i;
  return time !== null && numericOffset.test(text.slice(time.index));
}

/**
 * Epoch milliseconds of a stored Sprint date, or null when it cannot
 * be read as an instant.
 *
 * The canonical stored shapes go through `storedDeadlineEpochMs` (the overdue
 * pass's parser: date-only and offsetless datetime text is UTC, an explicit
 * offset keeps its instant). The Sprint write path only requires
 * `Date.parse`, so the non-ISO values it also accepts are read here with the
 * same rule with parenthetical comments ignored: an explicit numeric
 * offset or a named zone `Date.parse` knows (GMT/UTC and the US zones) keeps
 * its instant, and offsetless text is read as UTC rather than the host's
 * local zone. Anything else is null.
 */
export function storedSprintEpochMs(value: string): number | null {
  // Date.parse accepts a lowercase separator, but the SQLite-shaped reader uses T.
  const normalized = value.replace(/^(\d{4}-\d{2}-\d{2})t(?=\d{2}:)/, "$1T");
  const canonical = storedDeadlineEpochMs(normalized);
  if (canonical !== null) return canonical;
  // Validate the original legacy spelling before normalization can turn
  // unreadable text into a valid date.
  const original = Date.parse(value);
  if (Number.isNaN(original)) return null;
  const text = withoutComments(value);
  if (hasExplicitOffset(text)) return original;

  const utc = Date.parse(`${text} UTC`);
  return Number.isNaN(utc) ? null : utc;
}
