import { z } from "zod";

const githubTimestamp = z.iso.datetime({ offset: true });

function fractionalDigits(timestamp: string): string {
  return timestamp.match(/\.(\d+)/)?.[1]?.replace(/0+$/, "") ?? "";
}

function isOlder(incoming: string, stored: string): boolean {
  const difference = Date.parse(incoming) - Date.parse(stored);
  if (difference !== 0) return difference < 0;

  // Date.parse truncates to milliseconds. Keep any finer precision when ordering a tie.
  return fractionalDigits(incoming) < fractionalDigits(stored);
}

/** Orders GitHub snapshots by provider time, keeping the watermark on undated deliveries. */
export function githubIssueOrdering(incoming: unknown, stored?: string | null) {
  const timestamp = githubTimestamp.safeParse(incoming).data;
  if (timestamp === undefined) return { stale: false, watermark: stored };

  const previous = githubTimestamp.safeParse(stored).data;
  if (previous !== undefined && isOlder(timestamp, previous)) {
    return { stale: true, watermark: previous };
  }
  return { stale: false, watermark: timestamp };
}
