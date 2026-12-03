const DAY_MS = 24 * 60 * 60_000;

export interface DigestCalendarScan {
  now: number;
  /** An exclusive lower bound for a running scheduler, null for startup catch-up. */
  after: number | null;
  /** The previous scan time when retrying a failed window. */
  through?: number;
}

interface DigestOccurrence {
  date: string;
  instant: number;
}

// Represent local calendar fields on a UTC axis so arithmetic is independent
// of the server timezone and days need not be 24 hours on the instant axis.
function localClock(format: Intl.DateTimeFormat, instant: number): number {
  const parts = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, value]));
  return Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`);
}

function resolveLocalTime(format: Intl.DateTimeFormat, wallTime: number): number {
  // Sample on either side of the requested wall time, beyond both possible
  // offsets. IANA offset transitions are isolated within this interval.
  const before = wallTime - DAY_MS;
  const after = wallTime + DAY_MS;
  const beforeOffset = localClock(format, before) - before;
  const afterOffset = localClock(format, after) - after;
  const first = wallTime - beforeOffset;
  if (localClock(format, first) === wallTime) return first;
  const second = wallTime - afterOffset;
  if (localClock(format, second) === wallTime) return second;

  // A gap. Find the transition itself, which may be earlier than shifting
  // the requested wall time forward by the size of the gap.
  let low = Math.floor(second / 1000);
  let high = Math.floor(first / 1000);
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    const instant = middle * 1000;
    if (localClock(format, instant) - instant === beforeOffset) low = middle;
    else high = middle;
  }
  return high * 1000;
}

export function latestDigestOccurrence(
  cadence: "daily" | "weekly",
  timezone: string | null,
  localSendTime: string | null,
  scan: DigestCalendarScan,
): DigestOccurrence | null {
  const time = /^(\d{1,2}):(\d{2})$/.exec(localSendTime || "00:00");
  if (!time) return null;
  const hour = Number(time[1]);
  const minute = Number(time[2]);
  if (hour > 23 || minute > 59) return null;

  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: localSendTime ? (timezone ?? "UTC") : "UTC",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
  } catch {
    return null;
  }

  const interval = cadence === "daily" ? DAY_MS : 7 * DAY_MS;
  let day = Math.floor(localClock(format, scan.now) / DAY_MS) * DAY_MS;
  if (cadence === "weekly") day -= ((new Date(day).getUTCDay() + 6) % 7) * DAY_MS;
  const timeOfDay = (hour * 60 + minute) * 60_000;
  let instant = resolveLocalTime(format, day + timeOfDay);
  if (instant > scan.now) {
    day -= interval;
    instant = resolveLocalTime(format, day + timeOfDay);
  }
  if (scan.after !== null && instant <= scan.after) return null;
  if (scan.through !== undefined && instant > scan.through) return null;
  if (scan.after === null && scan.now >= resolveLocalTime(format, day + interval + timeOfDay)) return null;
  return { date: new Date(day).toISOString().slice(0, 10), instant };
}
