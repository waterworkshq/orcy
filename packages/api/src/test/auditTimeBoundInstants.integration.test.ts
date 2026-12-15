import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import jwt from "jsonwebtoken";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { auditExportSchedules, taskEvents, users } from "../db/schema/index.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { auditExportRoutes } from "../routes/auditExport.js";
import * as habitatService from "../services/habitatService.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as scheduledTaskService from "../services/scheduledTaskService.js";

const app = Fastify({ logger: false });
const token = jwt.sign({ sub: "time-bound-user", username: "time-bound-user", role: "admin" }, "dev-secret-change-in-production", { issuer: "orcy" });
const headers = { authorization: `Bearer ${token}` };
let base: string;
let archiveBase: string;
let archiveHabitatId: string;
let midnightBase: string;
let scheduleBase: string;
let scheduleHabitatId: string;

/** One instant on either side of midnight UTC, each stored the way its source wrote it. */
const MIDNIGHT_ROWS = {
  evening: "2020-01-01T19:00:00.000Z",
  utc: "2020-01-01T21:00:00.000Z",
  // The same instant as `utc`, stored with its own offset and so another stored date.
  offset: "2020-01-02T02:30:00.000+05:30",
} as const;

/** Rows around the window a scheduled export opens: the last 24 hours from a canonical UTC `since`. */
const SCHEDULE_ROWS = {
  "legacy-out": "2026-06-02T13:00:00.000Z",
  "legacy-early": "2026-06-03 01:00:00",
  "legacy-late": "2026-06-03 15:00:00",
  canonical: "2026-06-03T13:00:00.000Z",
  offset: "2026-06-03T20:00:00.000+05:30",
} as const;

const AT = "2020-01-01T00:10:00.000Z";

/** Stored timestamp text around {@link AT}: canonical, legacy, unreadable, and sub-millisecond forms. */
const ROWS = {
  "unreadable-empty": "",
  "date-only": "2020-01-01",
  "early-sqlite-clock": "2020-01-01 00:05:00",
  "at-sqlite-clock": "2020-01-01 00:10:00",
  "late-sqlite-clock": "2020-01-01 00:15:00",
  before: "2020-01-01T00:09:00.000Z",
  "at-offsetless": "2020-01-01T00:10:00",
  "unreadable-zone-name": "2020-01-01T00:10:00 UTC",
  "at-utc": AT,
  "at-utc-no-ms": "2020-01-01T00:10:00Z",
  after: "2020-01-01T00:11:00.000Z",
  "sub-below": "2020-02-02T00:00:00.0001Z",
  "sub-equal": "2020-02-02T00:00:00.0002Z",
  "sub-above": "2020-02-02T00:00:00.0003Z",
  "unreadable-text": "not-a-timestamp",
} as const;
type Row = keyof typeof ROWS;

/** Every fixture row, in the projection's order: raw `occurredAt` text, then id. */
const EVERY = Object.keys(ROWS) as Row[];
const id = (row: Row) => `task_event:tb-${row}`;
const ordered = (rows: readonly Row[]) => EVERY.filter((row) => rows.includes(row)).map(id);

/** Text order: the contract every bound that is not an explicit instant keeps. */
const textOrder = (bound: string, kind: "since" | "until") =>
  EVERY.filter((row) => (kind === "since" ? ROWS[row] >= bound : ROWS[row] <= bound)).map(id);

/** The same instant written for UTC, a zone east of it and a zone west of it. */
function formsOf(instant: string): Record<string, string> {
  const fraction = instant.slice(19, -1);
  const shifted = (offsetMinutes: number) => {
    const wall = new Date(Date.parse(`${instant.slice(0, 19)}Z`) + offsetMinutes * 60_000).toISOString().slice(0, 19);
    const sign = offsetMinutes < 0 ? "-" : "+";
    const minutes = Math.abs(offsetMinutes);
    return `${wall}${fraction}${sign}${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
  };
  return { utc: instant, east: shifted(330), west: shifted(-300) };
}

function seed(habitatId: string, taskId: string, prefix: string, rows: Record<string, string>) {
  for (const [name, timestamp] of Object.entries(rows)) {
    getDb().insert(taskEvents).values({ id: `${prefix}-${name}`, taskId, actorType: "human", actorId: "time-bound-user", action: "updated", timestamp }).run();
  }
}

async function get(url: string) {
  const response = await app.inject({ method: "GET", url, headers });
  expect(response.statusCode).toBe(200);
  return response;
}

const eventIds = (events: Array<{ id: string }>) => events.map((event) => event.id);

async function selection(query: string, root = base) {
  const list = (await get(`${root}/events?${query}`)).json();
  const downloads: Record<string, string[]> = {};
  for (const format of ["json", "jsonl", "csv"]) {
    const body = (await get(`${root}/export?format=${format}&${query}`)).body;
    // JSONL lines are one event each; CSV rows carry the id first, after the header.
    downloads[format] = format === "json" ? eventIds(JSON.parse(body))
      : body.trim().split("\n").slice(format === "csv" ? 1 : 0).map((line) => format === "csv" ? line.split(",")[0] : JSON.parse(line).id);
  }
  const summary = (await get(`${root}/summary?${query}`)).json();
  return {
    ids: eventIds(list.events),
    total: list.completenessSummary.totalEvents,
    truncated: list.warnings.some((warning: { code: string }) => warning.code === "result_truncated"),
    downloads,
    summaryTotal: summary.totalEvents,
    summaryByDay: summary.byDay,
  };
}

beforeAll(async () => {
  await initTestDb();
  const now = new Date().toISOString();
  getDb().insert(users).values({ id: "time-bound-user", username: "time-bound-user", passwordHash: "hash", displayName: "Time Bound User", role: "admin", createdAt: now, updatedAt: now }).run();
  for (const [name, prefix, rows] of [
    ["Audit time bounds", "tb", ROWS],
    ["Audit time bounds archive", "arch", {
      old: "2026-03-05T23:00:00.000Z",
      "early-clock": "2026-03-06 09:00:00",
      "early-east-offset": "2026-03-06T17:00:00+05:30",
      "west-offset": "2026-03-06T09:00:00-05:00",
      "late-clock": "2026-03-06 15:00:00",
      new: "2026-03-06T13:00:00.000Z",
    }],
    ["Audit time bounds midnight", "night", MIDNIGHT_ROWS],
    ["Audit time bounds schedule", "sched", SCHEDULE_ROWS],
  ] as const) {
    const { habitat, columns } = habitatService.createHabitat({ name, defaultColumns: true });
    const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: columns[0].id, title: "Mission", createdBy: "time-bound-user" });
    const task = taskRepo.createTask({ missionId: mission.id, title: "Task", createdBy: "time-bound-user" });
    seed(habitat.id, task.id, prefix, rows);
    if (name === "Audit time bounds") base = `/habitats/${habitat.id}/audit`;
    if (name === "Audit time bounds archive") {
      archiveBase = `/habitats/${habitat.id}/audit`;
      archiveHabitatId = habitat.id;
    }
    if (name === "Audit time bounds midnight") midnightBase = `/habitats/${habitat.id}/audit`;
    if (name === "Audit time bounds schedule") {
      scheduleBase = `/habitats/${habitat.id}/audit`;
      scheduleHabitatId = habitat.id;
    }
  }
  registerErrorHandler(app);
  await app.register(auditExportRoutes);
  await app.ready();
});
afterAll(async () => { await app.close(); closeDb(); });

describe("explicit audit time bounds select by instant", () => {
  it("seeds only the fixture rows, below the page cap", async () => {
    const response = await get(`${base}/events`);
    expect(eventIds(response.json().events)).toEqual(EVERY.map(id));
    expect(response.json().events.map((event: { occurredAt: string }) => event.occurredAt)).toEqual(EVERY.map((row) => ROWS[row]));
    expect(response.json().completenessSummary.totalEvents).toBe(EVERY.length);
    expect(response.json().warnings.some((warning: { code: string }) => warning.code === "result_truncated")).toBe(false);
  });

  // Rows whose instant is on the right side of the bound, plus stored text naming no instant,
  // which keeps text order against the bound's UTC form.
  const EXPECTED = {
    "2020-01-01T00:09:00.000Z": {
      since: ["before", "at-sqlite-clock", "late-sqlite-clock", "at-offsetless", "unreadable-zone-name", "at-utc", "at-utc-no-ms", "after", "sub-below", "sub-equal", "sub-above", "unreadable-text"],
      until: ["unreadable-empty", "date-only", "early-sqlite-clock", "before"],
    },
    [AT]: {
      since: ["at-sqlite-clock", "late-sqlite-clock", "at-offsetless", "at-utc", "at-utc-no-ms", "after", "sub-below", "sub-equal", "sub-above", "unreadable-text"],
      until: ["unreadable-empty", "date-only", "early-sqlite-clock", "at-sqlite-clock", "before", "at-offsetless", "unreadable-zone-name", "at-utc", "at-utc-no-ms"],
    },
    "2020-02-02T00:00:00.0002Z": {
      since: ["sub-equal", "sub-above", "unreadable-text"],
      until: ["unreadable-empty", "date-only", "early-sqlite-clock", "at-sqlite-clock", "late-sqlite-clock", "before", "at-offsetless", "unreadable-zone-name", "at-utc", "at-utc-no-ms", "after", "sub-below", "sub-equal"],
    },
  } as const satisfies Record<string, Record<"since" | "until", readonly Row[]>>;

  for (const [instant, expected] of Object.entries(EXPECTED)) {
    it.each(["since", "until"] as const)(`%s=${instant} selects the same events in UTC, +05:30 and -05:00`, async (kind) => {
      const perForm: Record<string, Awaited<ReturnType<typeof selection>>> = {};
      for (const [form, text] of Object.entries(formsOf(instant))) {
        // The east form's `+` must be percent-encoded, or the query parser reads it as a space.
        perForm[form] = await selection(`${kind}=${encodeURIComponent(text)}`);
      }
      expect(perForm.east).toEqual(perForm.utc);
      expect(perForm.west).toEqual(perForm.utc);
      expect(perForm.utc.ids).toEqual(ordered(expected[kind]));
      expect(perForm.utc.downloads).toEqual({ json: perForm.utc.ids, jsonl: perForm.utc.ids, csv: perForm.utc.ids });
      expect(perForm.utc.summaryTotal).toBe(expected[kind].length);
      expect(perForm.utc.total).toBe(expected[kind].length);
      expect(perForm.utc.truncated).toBe(false);
    });
  }

  it("keeps both bounds inclusive at the same instant, in every equivalent form", async () => {
    const at = formsOf(AT);
    const equality = ordered(["at-sqlite-clock", "at-offsetless", "at-utc", "at-utc-no-ms"]);
    for (const form of Object.values(at)) {
      const lower = new Set((await selection(`since=${encodeURIComponent(form)}`)).ids);
      const upper = new Set((await selection(`until=${encodeURIComponent(form)}`)).ids);
      const both = await selection(`since=${encodeURIComponent(form)}&until=${encodeURIComponent(form)}`);
      expect(both.ids).toEqual(equality);
      expect(both.summaryTotal).toBe(equality.length);
      expect(both.downloads).toEqual({ json: equality, jsonl: equality, csv: equality });
      expect([...lower].filter((id) => upper.has(id))).toEqual(equality);
    }
    const mixed = await selection(`since=${encodeURIComponent(at.west)}&until=${encodeURIComponent(at.east)}`);
    expect(mixed.ids).toEqual(equality);
  });

  it("keeps raw timestamps, text order and paging under an explicit bound", async () => {
    const since = ordered(EXPECTED[AT].since);
    const at = formsOf(AT);
    // Unreadable stored text keeps text order against each bound's UTC form, between them here.
    const window = await selection(`since=${encodeURIComponent(formsOf("2020-01-01T00:09:00.000Z").west)}&until=${encodeURIComponent(at.east)}`);
    expect(window.ids).toEqual(ordered(["before", "at-sqlite-clock", "at-offsetless", "unreadable-zone-name", "at-utc", "at-utc-no-ms"]));
    expect(window.summaryByDay).toEqual([{ date: "2020-01-01", count: 6 }]);

    for (const form of Object.values(formsOf(AT))) {
      const asc = (await get(`${base}/events?since=${encodeURIComponent(form)}`)).json();
      const desc = (await get(`${base}/events?since=${encodeURIComponent(form)}&order=desc`)).json();
      const page = (await get(`${base}/events?since=${encodeURIComponent(form)}&limit=3&offset=4`)).json();
      expect(asc.events.map((event: { occurredAt: string }) => event.occurredAt)).toEqual(EXPECTED[AT].since.map((row) => ROWS[row]));
      expect(asc.events[0]).toMatchObject({ id: id("at-sqlite-clock"), occurredAt: "2020-01-01 00:10:00" });
      expect(eventIds(desc.events)).toEqual(since.toReversed());
      expect(eventIds(page.events)).toEqual(since.slice(4, 7));
      expect(page.completenessSummary.totalEvents).toBe(since.length);
    }
  });

  it.each([
    ["date-only", "since", "2020-01-01"],
    ["date-only", "until", "2020-01-01"],
    ["offsetless", "since", "2020-01-01T00:10:00"],
    ["offsetless", "until", "2020-01-01T00:10:00"],
    ["impossible calendar date", "since", "2020-02-31T00:00:00.000Z"],
    ["impossible calendar date", "until", "2020-02-31T00:00:00.000Z"],
    ["malformed", "since", "not-a-date"],
    ["malformed", "until", "not-a-date"],
    ["empty", "since", ""],
    ["empty", "until", ""],
  ] as const)("keeps text order for a %s bound (%s)", async (_label, kind, bound) => {
    // An empty bound is no filter at all.
    const expected = bound ? textOrder(bound, kind) : EVERY.map(id);
    const result = await selection(`${kind}=${encodeURIComponent(bound)}`);
    expect(result.ids).toEqual(expected);
    expect(result.total).toBe(expected.length);
    expect(result.summaryTotal).toBe(expected.length);
    expect(result.downloads).toEqual({ json: expected, jsonl: expected, csv: expected });
  });
});

describe("audit archival", () => {
  it("keeps selecting by instant against the canonical cutoff", async () => {
    const archivesDir = mkdtempSync(join(tmpdir(), "orcy-audit-time-bounds-"));
    vi.stubEnv("ARCHIVES_DIR", archivesDir);
    const { archiveOldEvents } = await import("../services/auditArchivalService.js");
    try {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-06-04T12:34:56.789Z"));
      // Cutoff 2026-03-06T12:34:56.789Z. `early-clock` (09:00Z) and `early-east-offset` (11:30Z)
      // are older than the cutoff; `west-offset` (14:00Z), `late-clock` (15:00Z) and `new` (13:00Z)
      // are younger, whatever their stored form.
      const result = archiveOldEvents(archiveHabitatId);
      vi.useRealTimers();
      const archived = JSON.parse(readFileSync(result.archivePath, "utf-8"));
      expect(archived.metadata.sourceRange.until).toBe("2026-03-06T12:34:56.789Z");
      expect(archived.events.map((event: { id: string }) => event.id)).toEqual(["task_event:arch-old", "task_event:arch-early-clock", "task_event:arch-early-east-offset"]);
      expect(archived.events.map((event: { occurredAt: string }) => event.occurredAt)).toEqual(["2026-03-05T23:00:00.000Z", "2026-03-06 09:00:00", "2026-03-06T17:00:00+05:30"]);
      expect(result.archivedCount).toBe(3);
      expect(eventIds((await get(`${archiveBase}/events`)).json().events)).toEqual(["task_event:arch-late-clock", "task_event:arch-west-offset", "task_event:arch-new"]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      rmSync(archivesDir, { recursive: true, force: true });
    }
  });
});

describe("audit summary day labels", () => {
  it("keeps each event's stored date under equivalent bounds across midnight", async () => {
    // Every east bound falls on January 2 in its own zone while its instant is on January 1 UTC.
    const dusk = { east: "2020-01-02T02:00:00.000+05:30", utc: "2020-01-01T20:30:00.000Z" };
    const night = { east: "2020-01-02T02:30:00.000+05:30", utc: "2020-01-01T21:00:00.000Z" };
    const since = { east: "2020-01-02T00:00:00.000+05:30", utc: "2020-01-01T18:30:00.000Z" };
    const byDusk = await selection(`until=${encodeURIComponent(dusk.east)}`, midnightBase);
    expect(byDusk.ids).toEqual(["task_event:night-evening"]);
    expect(byDusk.summaryByDay).toEqual([{ date: "2020-01-01", count: 1 }]);
    expect(await selection(`since=${encodeURIComponent(since.east)}&until=${encodeURIComponent(dusk.east)}`, midnightBase)).toEqual(byDusk);
    for (const [kind, bound] of [["until", dusk], ["until", night], ["since", since]] as const) {
      expect((await selection(`${kind}=${encodeURIComponent(bound.east)}`, midnightBase)).summaryByDay)
        .toEqual((await selection(`${kind}=${encodeURIComponent(bound.utc)}`, midnightBase)).summaryByDay);
    }
    const byNight = await selection(`until=${encodeURIComponent(night.utc)}`, midnightBase);
    expect(byNight.ids).toEqual(["night-evening", "night-utc", "night-offset"].map((row) => `task_event:${row}`));
    // An instant stored with its own offset keeps that stored date; labels are never redrawn.
    expect(byNight.summaryByDay).toEqual([{ date: "2020-01-01", count: 2 }, { date: "2020-01-02", count: 1 }]);
  });
});

describe("scheduled audit exports", () => {
  it("read the rolling window by instant at its first day", async () => {
    const now = new Date("2026-06-04T12:00:00.000Z");
    getDb().insert(auditExportSchedules).values({
      id: "tb-schedule",
      habitatId: scheduleHabitatId,
      name: "Daily",
      format: "json",
      schedule: "0 0 * * *",
      nextRunAt: new Date(now.getTime() - 60_000).toISOString(),
      createdBy: "time-bound-user",
    }).run();
    const exportDir = join(process.cwd(), "exports", scheduleHabitatId);
    try {
      vi.useFakeTimers();
      vi.setSystemTime(now);
      // The scheduler opens its own window: the last 24 hours, written as canonical UTC.
      const since = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
      const run = scheduledTaskService.processDueAuditExports();
      vi.useRealTimers();
      expect(run).toEqual({ executed: 1, failed: 0 });
      const [file] = readdirSync(exportDir);
      // `legacy-late` is inside the window by instant beside the canonical and offset rows.
      const expected = ["task_event:sched-legacy-late", "task_event:sched-canonical", "task_event:sched-offset"];
      expect(eventIds(JSON.parse(readFileSync(join(exportDir, file), "utf-8")))).toEqual(expected);
      expect(eventIds((await get(`${scheduleBase}/export?format=json&since=${since}`)).json())).toEqual(expected);
    } finally {
      vi.useRealTimers();
      rmSync(exportDir, { recursive: true, force: true });
    }
  });
});
