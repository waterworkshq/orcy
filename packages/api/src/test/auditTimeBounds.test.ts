import { describe, expect, it } from "vitest";
import type { AuditEvent } from "@orcy/shared/types";
import { matchesFilters, resolveTimeBounds } from "../services/auditProjection/helpers.js";

const AT = "2020-01-01T00:10:00.000Z";

const event = (occurredAt: string) => ({ habitatId: "h", occurredAt }) as AuditEvent;

/** Whether a stored timestamp survives the given bounds; explicit-instant reading unless opted out. */
const selected = (
  occurredAt: string,
  bounds: { since?: string; until?: string },
  instantTimeBounds = true,
) => matchesFilters(event(occurredAt), { habitatId: "h", instantTimeBounds, ...bounds });

/** Text order: the contract kept by every bound that is not an explicit instant. */
const textOrder = (occurredAt: string, bound: string, kind: "since" | "until") =>
  kind === "since" ? occurredAt >= bound : occurredAt <= bound;

/** Some equivalent ways of writing {@link AT} that the explicit-instant grammar accepts. */
const FORMS = [
  "2020-01-01T00:10:00.000Z",
  "2020-01-01T00:10:00Z",
  "2020-01-01T00:10:00.0Z",
  "2020-01-01T00:10:00.000000Z",
  "2020-01-01T05:40:00+05:30",
  "2019-12-31T19:10:00.000-05:00",
  "2020-01-01T00:10:00-00:00",
];

describe("audit time bounds", () => {
  it.each(FORMS)("compares the explicit bound %s by its instant", (form) => {
    expect(selected(AT, { since: form })).toBe(true);
    expect(selected(AT, { until: form })).toBe(true);
    expect(selected("2020-01-01T00:09:59.999Z", { since: form })).toBe(false);
    expect(selected("2020-01-01T00:09:59.999Z", { until: form })).toBe(true);
    expect(selected("2020-01-01T00:10:00.001Z", { since: form })).toBe(true);
    expect(selected("2020-01-01T00:10:00.001Z", { until: form })).toBe(false);
  });

  it.each([
    "2020-01-01 00:10:00",
    "2020-01-01T00:10:00",
    "2020-01-01T00:10:00z",
    "2020-01-01T00:10:00.000Z ",
    "2020-01-01 00:10:00.000Z",
    "2020-01-01T05:40:00.000+05:30",
    "2019-12-31T19:10:00-0500",
  ])("reads the stored timestamp %s by its instant", (stored) => {
    expect(selected(stored, { since: AT })).toBe(true);
    expect(selected(stored, { until: AT })).toBe(true);
    expect(selected(stored, { since: "2020-01-01T00:10:00.001Z" })).toBe(false);
    expect(selected(stored, { until: "2020-01-01T00:09:59.999Z" })).toBe(false);
  });

  it("keeps fraction digits beyond the milliseconds Date keeps", () => {
    const forms = [
      "2020-02-02T00:00:00.0002Z",
      "2020-02-02T00:00:00.00020Z",
      "2020-02-02T00:00:00.000200Z",
      "2020-02-01T19:00:00.0002-05:00",
      "2020-02-02T05:30:00.00020+05:30",
    ];
    for (const form of forms) {
      expect(selected("2020-02-02T00:00:00.0001Z", { since: form })).toBe(false);
      expect(selected("2020-02-02T00:00:00.0001Z", { until: form })).toBe(true);
      expect(selected("2020-02-02T00:00:00.0001999Z", { since: form })).toBe(false);
      expect(selected("2020-02-02T00:00:00.0002Z", { since: form, until: form })).toBe(true);
      expect(selected("2020-02-02T00:00:00.0003Z", { since: form })).toBe(true);
      expect(selected("2020-02-02T00:00:00.0003Z", { until: form })).toBe(false);
    }
  });

  it("treats a fraction as the same instant however its trailing zeros and zone are written", () => {
    const groups = [
      {
        forms: ["2020-02-02T00:00:00.0002Z", "2020-02-02T00:00:00.00020Z", "2020-02-02T00:00:00.0002000Z", "2020-02-02T05:30:00.0002+05:30"],
        stored: ["2020-02-02T00:00:00.0002Z", "2020-02-02T00:00:00.00020Z", "2020-02-02 00:00:00.000200"],
        below: "2020-02-02T00:00:00.00019999Z",
        above: "2020-02-02T00:00:00.00020001Z",
        unreadable: "2020-02-02T00:00:00.0003 UTC",
      },
      {
        // A fraction that is all zeros is no fraction at all.
        forms: ["2020-02-02T00:00:00.000Z", "2020-02-02T00:00:00.0000Z", "2020-02-02T05:30:00.00000+05:30"],
        stored: ["2020-02-02T00:00:00.000Z", "2020-02-02T00:00:00.0000Z", "2020-02-02 00:00:00.0000"],
        below: "2020-02-01T23:59:59.999Z",
        above: "2020-02-02T00:00:00.001Z",
        unreadable: "2020-02-02T00:00:00.001 UTC",
      },
    ];
    for (const { forms, stored, below, above, unreadable } of groups) {
      for (const form of forms) {
        for (const at of stored) expect(selected(at, { since: form, until: form })).toBe(true);
        // Order holds on both sides of the instant, including one digit far past the milliseconds.
        expect(selected(below, { since: form })).toBe(false);
        expect(selected(below, { until: form })).toBe(true);
        expect(selected(above, { since: form })).toBe(true);
        expect(selected(above, { until: form })).toBe(false);
        // Stored text naming no instant meets the same UTC form whichever spelling was sent.
        expect(selected(unreadable, { since: form })).toBe(true);
        expect(selected(unreadable, { until: form })).toBe(false);
      }
    }
  });

  it("reads a fraction of any length in linear time, trailing zeros aside", () => {
    // 262,000 digits past the milliseconds. A trailing-zero regex that retries from every digit
    // needs about half a minute on this, past the test timeout; a scan from the end does not.
    const bound = `2020-02-02T00:00:00.000${"0".repeat(262_000)}1Z`;
    const equal = `${bound.slice(0, -1)}00Z`;
    const below = "2020-02-02T00:00:00.000Z";
    const above = `${bound.slice(0, -2)}11Z`;
    const within = (occurredAt: string, since?: string, until?: string) => {
      const query = { habitatId: "h", instantTimeBounds: true, since, until };
      return matchesFilters(event(occurredAt), query, resolveTimeBounds(query));
    };
    expect(within(equal, bound, bound)).toBe(true);
    expect(within(below, bound)).toBe(false);
    expect(within(below, undefined, bound)).toBe(true);
    expect(within(above, bound)).toBe(true);
    expect(within(above, undefined, bound)).toBe(false);
  });

  it("keeps text order against the bound's UTC form for stored text that names no instant", () => {
    const unreadable = ["2020-01-01T00:10:00 UTC", "", "not-a-timestamp", "2020-13-45", " 2020-01-01T00:10:00.000Z", "1577837400000"];
    for (const stored of unreadable) {
      for (const form of FORMS) {
        expect(selected(stored, { since: form })).toBe(textOrder(stored, AT, "since"));
        expect(selected(stored, { until: form })).toBe(textOrder(stored, AT, "until"));
      }
      expect(selected(stored, { since: "2020-02-01T19:00:00.0002-05:00" })).toBe(textOrder(stored, "2020-02-02T00:00:00.0002Z", "since"));
    }
  });

  it.each([
    "2020-01-01",
    "2020-01-01T00:10:00",
    "2020-01-01T00:10:00.000",
    "2020-01-01 00:10:00.000Z",
    "2020-01-01T00:10Z",
    "2020-01-01T00:10:00z",
    "2020-01-01T00:10:00+0530",
    " 2020-01-01T00:10:00.000Z",
    "2020-01-01T00:10:00 UTC",
    "2020-02-31T00:10:00.000Z",
    "2020-01-01T24:00:00Z",
    "yesterday",
  ])("keeps text order for the bound %s, which is not an explicit instant", (bound) => {
    for (const stored of [
      AT,
      "2020-01-01 00:10:00",
      "2020-01-01T00:10:00Z",
      "2020-01-01T00:00:00.000Z",
      "2019-12-31T19:00:00.000Z",
      "2020-03-01T00:00:00.000Z",
      "2020-01-02T00:00:00.000Z",
      "",
    ]) {
      expect(selected(stored, { since: bound })).toBe(textOrder(stored, bound, "since"));
      expect(selected(stored, { until: bound })).toBe(textOrder(stored, bound, "until"));
    }
  });

  it("keeps text order without the opt-in, as archival, scheduled exports and bundles read", () => {
    expect(selected(AT, { since: "2020-01-01T00:10:00Z" }, false)).toBe(false);
    expect(selected(AT, { since: "2019-12-31T19:10:00.000-05:00" }, false)).toBe(true);
    expect(selected("2020-01-01 00:10:00", { until: AT }, false)).toBe(true);
    expect(selected("2020-01-01T00:11:00.000+05:30", { until: AT }, false)).toBe(false);
  });

  it("reads an impossible stored calendar date the way SQLite does", () => {
    const stored = "2020-02-31T10:00:00Z";
    expect(selected(stored, { since: "2020-03-02T00:00:00.000Z" })).toBe(true);
    expect(selected(stored, { until: "2020-03-01T00:00:00.000Z" })).toBe(false);
  });
});
