import { describe, expect, it } from "vitest";
import { storedSprintEpochMs } from "../lib/storedSprint.js";

describe("stored Sprint instants", () => {
  it.each([
    ["date only", "2026-06-16", "00:00:00"],
    ["stored ISO with trailing space", "2026-06-16T10:00:00Z ", "10:00:00"],
    ["SQLite datetime", "2026-06-16 10:00:00", "10:00:00"],
    ["offsetless lowercase t", "2026-06-16t10:00:00", "10:00:00"],
    ["lowercase t with offset", "2026-06-16t10:00:00+05:30", "04:30:00"],
    ["compact ISO offset", "2026-06-16T10:00:00-0530", "15:30:00"],
    ["time first before dashed year", "10:00 06-16-2026", "10:00:00"],
    ["time first before dashed day", "10:00 2026-06-16", "10:00:00"],
    ["interior named offset after time", "10:00 GMT-5 06-16-2026", "15:00:00"],
    ["interior named offset before time", "June 16 2026 GMT-5 10:00", "15:00:00"],
    ["interior attached numeric offset", "10:00-0500 06-16-2026", "15:00:00"],
    ["interior standalone numeric offset", "10:00 -0500 06-16-2026", "15:00:00"],
    ["offset after an interior comment", "10:00 (India) -0500 06-16-2026", "15:00:00"],
    ["offset before an interior comment", "10:00 GMT-5 (PDT) 06-16-2026", "15:00:00"],
    ["interior comment with a zone", "10:00 (GMT-5 (EST)) 06-16-2026", "10:00:00"],
    ["ignored leading zone name", "UTC 10:00 06-16-2026", "10:00:00"],
    ["time first with standalone offset", "10:00 06-16-2026 -0500", "15:00:00"],
    ["legacy date with AM and offset", "June 16 2026 10:00 AM -0500", "15:00:00"],
    ["bare offset after short legacy time", "June 16 2026 1:2-5", "06:02:00"],
    ["named zone offset on date-only text", "June 16 2026 GMT -5", "05:00:00"],
    ["named zone only", "June 16 2026 10:00 PDT", "17:00:00"],
    ["GMT with hour-only offset", "June 16 2026 10:00 GMT-5", "15:00:00"],
    ["UTC with hour-only offset", "June 16 2026 10:00 UTC+5", "05:00:00"],
    ["GMT with offset minutes", "June 16 2026 10:00 GMT+5:30", "04:30:00"],
    ["PDT with hour-only offset", "June 16 2026 10:00 PDT-7", "17:00:00"],
    ["UT with hour-only offset", "June 16 2026 10:00 UT-5", "15:00:00"],
    ["Z with hour-only offset", "June 16 2026 10:00 Z+5", "05:00:00"],
    ["GMT with three-digit offset", "June 16 2026 10:00 GMT+005", "09:55:00"],
    ["UTC with single-digit offset minutes", "June 16 2026 10:00 UTC+5:3", "04:57:00"],
    ["GMT with padded offset", "June 16 2026 10:00 GMT+05:30", "04:30:00"],
    ["offset followed by a comment", "June 16 2026 10:00 GMT+0530 (India)", "04:30:00"],
    ["offsetless with a comment", "June 16 2026 10:00 (India)", "10:00:00"],
    ["offsetless with a write-admitted unclosed comment", "June 16 2026 10:00 (open", "10:00:00"],
    ["explicit offset with a write-admitted unclosed comment", "10:00 GMT-5 06-16-2026 (open", "15:00:00"],
  ])("reads %s at the expected UTC epoch", (_label, date, utcTime) => {
    expect(storedSprintEpochMs(date)).toBe(Date.parse(`2026-06-16T${utcTime}Z`));
  });

  it.each(["", "unreadable", "June 16 2026 10:00(open", "June 16 2026 10:00(closed)"])(
    "rejects unreadable legacy text (%s)",
    (date) => {
      expect(Date.parse(date)).toBeNaN();
      expect(storedSprintEpochMs(date)).toBeNull();
    },
  );
});
