import { INSIGHTS_TAG_MAX, resetConfig } from "@orcy/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  compareInstantAndIdDesc,
  normalizeTimestampBound,
} from "../../../api/src/repositories/events/stats-helpers.js";
import { KanbanApiClient } from "../api.js";
import { logger } from "../logger.js";
import { composeMissionContext, type MissionContextClients } from "../services/mission-context.js";
import type { MissionContext, ProjectInsight } from "../types.js";

const FETCH_FAILED = "mission_context_project_insights_fetch_failed";
/**
 * `YYYY-MM-DD`, then optionally `hh:mm:ss` with a fraction and a zone, joined by `T`, a space or nothing:
 * exactly the spellings the list's key expression parses (agrees with SQLite on 6,605 generated spellings).
 * Anything else has a NULL key there and sorts last on DESC.
 */
const LIST_KEYABLE = /^\d{4}-\d{2}-\d{2}($|[T ]?\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:?\d{2})?$)/;
const tag = (label: string) => `label:${label}`;
const manyLabels = (count: number) => Array.from({ length: count }, (_, i) => `l${i}`);
const ids = (ctx: MissionContext) => ctx.projectInsights?.map((row) => row.id);

function insight(id: string, tags: string[], minute: number, spelled?: string): ProjectInsight {
  const promotedAt = spelled ?? new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  return {
    id,
    habitatId: "h1",
    sourcePulseId: null,
    sourceMission: null,
    signalType: "finding",
    subject: id,
    body: "",
    relevanceTags: tags,
    promotedBy: "agent",
    promotedAt,
    isActive: true,
    createdAt: promotedAt,
  };
}

/**
 * Route-shaped stand-in for `GET /insights?tags=`: it parses the wire string the way the route does,
 * refuses past the shared bound, and answers in the route's canonical order under the requested limit.
 */
function insightsRoute(
  store: ProjectInsight[],
  outage: (tags: string[]) => boolean = () => false,
) {
  const calls: Array<{ tags: string[]; limit: number | undefined }> = [];
  let inFlight = 0;
  let peakInFlight = 0;
  const getRelevantInsights = vi.fn(async (habitatId: string, tags: string[], limit?: number) => {
    try {
      const parsed = tags.join(",").split(",").map((t) => t.trim()).filter(Boolean);
      calls.push({ tags: parsed, limit });
      peakInFlight = Math.max(peakInFlight, ++inFlight);
      await Promise.resolve(); // a caller that fires its batches without awaiting overlaps here
      if (parsed.length > INSIGHTS_TAG_MAX) {
        throw new Error(`API 400: At most ${INSIGHTS_TAG_MAX} tags allowed`);
      }
      if (outage(parsed)) throw new Error("API 503: Service Unavailable");
      // The list's own order, read off the API's JavaScript twin of its SQL instant key. For a value the
      // list cannot key the twin falls back to the raw text, so those get no key here: the list's key is
      // NULL and the row sorts last on DESC (all measured against real SQLite).
      const key = (row: ProjectInsight) => ({
        instant: LIST_KEYABLE.test(row.promotedAt) ? normalizeTimestampBound(row.promotedAt) : null,
        id: row.id,
      });
      return store
        .filter((row) => row.habitatId === habitatId && row.relevanceTags.some((t) => parsed.includes(t)))
        .sort((a, b) => compareInstantAndIdDesc(key(a), key(b)))
        .slice(0, limit ?? 5);
    } finally {
      inFlight--;
    }
  });
  return { getRelevantInsights, calls, peakInFlight: () => peakInFlight };
}

function clientsFor(
  insightClient: ReturnType<typeof insightsRoute>,
  labels: string[],
): MissionContextClients {
  return {
    mission: {
      getMissionDetails: vi.fn().mockResolvedValue({
        mission: { id: "m1", title: "Mission", habitatId: "h1", labels },
        tasks: [],
        dependencies: { dependsOn: [], blocks: [] },
      }),
    },
    pulse: { getPulseDigest: vi.fn().mockResolvedValue(undefined) },
    insight: insightClient,
    skill: { getHabitatSkill: vi.fn().mockResolvedValue({ skill: null }) },
  } as unknown as MissionContextClients;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetConfig();
});

describe("composeMissionContext project insights", () => {
  it("reads a Mission past the tag bound in bounded sequential batches and keeps tail-label insights", async () => {
    const labels = [
      ...manyLabels(150),
      ...manyLabels(40), // repeated labels collapse onto one tag
      ...Array.from({ length: 30 }, (_, i) => `c${i}, c${i}-alt`), // a comma label contributes both segments
      "segments, ,", // blank segments contribute nothing
    ];
    const store = [
      insight("tail-alt", [tag("c29-alt")], 9),
      insight("tail-segments", [tag("segments")], 8),
      ...manyLabels(5).map((l) => insight(`fill-${l}`, [tag(l)], Number(l.slice(1)))),
    ];
    const route = insightsRoute(store);

    const ctx = await composeMissionContext(clientsFor(route, labels), "m1");

    // 150 + 60 + 1 distinct tags: both tail insights come from the last batch.
    expect(ids(ctx)).toEqual(["tail-alt", "tail-segments", "fill-l4", "fill-l3", "fill-l2"]);
    expect(route.calls.map((call) => call.tags.length)).toEqual([
      INSIGHTS_TAG_MAX,
      INSIGHTS_TAG_MAX,
      211 - 2 * INSIGHTS_TAG_MAX,
    ]);
    expect(route.calls.map((call) => call.limit)).toEqual([5, 5, 5]);
    expect(route.peakInFlight()).toBe(1);
    const sent = route.calls.flatMap((call) => call.tags);
    expect(new Set(sent).size).toBe(211);
    expect(sent.filter((t) => t !== t.trim() || !t.startsWith("label:"))).toEqual([]);
  });

  it("applies one global order before the context limit instead of concatenating per-batch top fives", async () => {
    const store = [
      insight("older-6", [tag("l0")], 6),
      insight("older-5", [tag("l1")], 5),
      insight("older-4", [tag("l2")], 4),
      insight("older-3", [tag("l3")], 3),
      insight("older-2", [tag("l4")], 2),
      insight("newest", [tag("l100")], 20),
      insight("newer", [tag("l100")], 19),
    ];
    const route = insightsRoute(store);

    const ctx = await composeMissionContext(clientsFor(route, manyLabels(101)), "m1");

    expect(ids(ctx)).toEqual(["newest", "newer", "older-6", "older-5", "older-4"]);
  });

  it("returns an insight matched by several batches once, without crowding out another", async () => {
    const store = [
      insight("shared", [tag("l0"), tag("l100")], 30),
      ...[1, 2, 3, 4].map((n) => insight(`only-${n}`, [tag(`l${n}`)], n)),
    ];
    const route = insightsRoute(store);

    const ctx = await composeMissionContext(clientsFor(route, manyLabels(101)), "m1");

    expect(ids(ctx)).toEqual(["shared", "only-4", "only-3", "only-2", "only-1"]);
  });

  it.each([
    {
      where: "inside one batch",
      labels: ["a", "B"],
      store: [insight("B", [tag("B")], 7), insight("a", [tag("a")], 7)],
    },
    {
      where: "across batches",
      labels: manyLabels(101),
      store: [insight("B", [tag("l100")], 7), insight("a", [tag("l0")], 7)],
    },
  ])("orders an equal promotedAt by id, binary descending, $where", async ({ labels, store }) => {
    const ctx = await composeMissionContext(clientsFor(insightsRoute(store), labels), "m1");

    expect(ids(ctx)).toEqual(["a", "B"]);
  });

  const kept = [5, 4, 3, 2, 1].map((n) => insight(`kept-${n}`, [tag(`l${n - 1}`)], n));
  const down = (tags: string[], outage: string[]) =>
    outage.includes("*") || tags.some((t) => outage.includes(t.slice("label:".length)));

  it.each([
    { name: "a later batch failing", labels: manyLabels(101), outage: ["l100"], store: kept, expected: kept.map((row) => row.id), status: "partial", calls: 2, warns: 1 },
    { name: "the surviving batch matching nothing", labels: manyLabels(101), outage: ["l100"], store: [], expected: [], status: "partial", calls: 2, warns: 1 },
    { name: "every batch failing", labels: manyLabels(101), outage: ["*"], store: kept, expected: [], status: "failed", calls: 2, warns: 2 },
    { name: "a genuine no-match", labels: manyLabels(3), outage: [], store: [], expected: [], status: undefined, calls: 1, warns: 0 },
    { name: "a Mission without labels", labels: [], outage: [], store: kept, expected: [], status: undefined, calls: 0, warns: 0 },
    { name: "only blank label segments", labels: ["", " , ", ","], outage: [], store: kept, expected: [], status: undefined, calls: 0, warns: 0 },
    { name: "a label that is not a string", labels: [42 as unknown as string], outage: [], store: kept, expected: [], status: "failed", calls: 0, warns: 1 },
  ])("reports $name with status $status", async ({ labels, outage, store, expected, status, calls, warns }) => {
    const route = insightsRoute(store, (tags) => down(tags, outage));
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const ctx = await composeMissionContext(clientsFor(route, labels), "m1");

    expect(ids(ctx)).toEqual(expected);
    expect(ctx.projectInsightsStatus).toBe(status);
    expect("projectInsightsStatus" in ctx).toBe(status !== undefined);
    expect(route.getRelevantInsights).toHaveBeenCalledTimes(calls);
    expect(warn.mock.calls.filter(([event]) => event === FETCH_FAILED)).toHaveLength(warns);
  });

  it.each([
    { labels: ["a,b"], tags: ["label:a", "label:b"] },
    { labels: [" x , ,y ", ""], tags: ["label:x", "label:y"] },
    { labels: ["b", "a,b"], tags: ["label:b", "label:a"] },
  ])("sends $labels as the comma-free deduplicated tags $tags", async ({ labels, tags }) => {
    const route = insightsRoute([]);

    await composeMissionContext(clientsFor(route, labels), "m1");

    expect(route.calls.map((call) => call.tags)).toEqual([tags]);
  });

  // Expected orders below were measured on real SQLite running the list's own ORDER BY expression.
  it.each([
    {
      spelling: "sub-millisecond fractions",
      store: [
        insight("sub-ms", [tag("l0")], 0, "2026-06-09T13:00:00.0009Z"),
        insight("tie-z", [tag("l1")], 0, "2026-06-09T13:00:00.000Z"),
      ],
      expected: ["sub-ms", "tie-z"],
    },
    {
      // The list gives this string no instant key, so the row sorts last.
      spelling: "a compact time string the list gives no key",
      store: [
        insight("tie-z", [tag("l1")], 0, "2026-06-09T13:00:00.000Z"),
        insight("compact", [tag("l0")], 0, "2026-06-09T183000+0530"),
      ],
      expected: ["tie-z", "compact"],
    },
    {
      // The list reads a zone-less time as UTC and breaks the instant tie on id; the client's own parser
      // cannot read it and would sort it last instead.
      spelling: "a zone-less time",
      store: [
        insight("tie-z", [tag("l1")], 0, "2026-06-09T13:00:00.000Z"),
        insight("zone-less", [tag("l0")], 0, "2026-06-09T13:00:00"),
      ],
      expected: ["zone-less", "tie-z"],
    },
    {
      spelling: "canonical, offset, date-only and sub-millisecond rows at once",
      store: [
        insight("tie-a", [tag("l0")], 0, "2026-06-09T18:30:00.000+05:30"),
        insight("tie-z", [tag("l1")], 0, "2026-06-09T13:00:00.000Z"),
        insight("old-date", [tag("l2")], 0, "2026-06-08"),
        insight("new-offset", [tag("l3")], 0, "2026-06-09T10:00:00.000-04:00"),
        insight("sub-ms", [tag("l4")], 0, "2026-06-09T13:00:00.0009Z"),
      ],
      expected: ["new-offset", "sub-ms", "tie-z", "tie-a", "old-date"],
    },
  ])("keeps the list's own order for one batch under $spelling", async ({ store, expected }) => {
    const ctx = await composeMissionContext(clientsFor(insightsRoute(store), manyLabels(5)), "m1");

    expect(ids(ctx)).toEqual(expected);
  });

  it.each([
    {
      order: "a finer fraction ranking after its whole millisecond",
      store: [
        insight("tie-z", [tag("l0")], 0, "2026-06-09T13:00:00.000Z"),
        insight("sub-ms", [tag("l100")], 0, "2026-06-09T13:00:00.0009Z"),
      ],
      expected: ["sub-ms", "tie-z"],
    },
    {
      order: "a fraction past .999 carrying into the next second",
      store: [
        insight("c-999", [tag("l0")], 0, "2026-06-09T13:00:00.999Z"),
        insight("a-9999", [tag("l0")], 0, "2026-06-09T13:00:00.9999Z"),
        insight("b-next", [tag("l100")], 0, "2026-06-09T13:00:01.000Z"),
      ],
      expected: ["b-next", "a-9999", "c-999"],
    },
    {
      order: "equal instants spelled with different fraction lengths tying by id",
      store: [
        insight("a-long", [tag("l0")], 0, "2026-06-09T13:00:00.00010Z"),
        insight("b-short", [tag("l100")], 0, "2026-06-09T13:00:00.0001Z"),
      ],
      expected: ["b-short", "a-long"],
    },
    {
      order: "a longer fraction that shares a zero with a shorter one ranking after it",
      store: [
        insight("b-shorter", [tag("l100")], 0, "2026-06-09T13:00:00.0001Z"),
        insight("a-longer", [tag("l0")], 0, "2026-06-09T13:00:00.000101Z"),
      ],
      expected: ["a-longer", "b-shorter"],
    },
    {
      order: "two fractions that differ only where a number loses precision",
      store: [
        insight("a-later", [tag("l0")], 0, "2026-06-09T13:00:00.0000000002Z"),
        insight("b-earlier", [tag("l100")], 0, "2026-06-09T13:00:00.0000000001Z"),
      ],
      expected: ["a-later", "b-earlier"],
    },
  ])("orders $order across batches like the list", async ({ store, expected }) => {
    const ctx = await composeMissionContext(clientsFor(insightsRoute(store), manyLabels(101)), "m1");

    expect(ids(ctx)).toEqual(expected);
  });

  it("merges batches in list order when a row's timestamp has no instant key", async () => {
    const store = [
      insight("compact", [tag("l100")], 0, "2026-06-09T183000+0530"),
      insight("tie-z", [tag("l0")], 0, "2026-06-09T13:00:00.000Z"),
    ];
    const route = insightsRoute(store);

    const ctx = await composeMissionContext(clientsFor(route, manyLabels(101)), "m1");

    // The list gives this string a NULL key and sorts it last; the merge has no key for it and does the same.
    expect(ids(ctx)).toEqual(["tie-z", "compact"]);
  });

  it("puts the batch limit on the wire only when one is given", async () => {
    const searches: string[] = [];
    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request) => {
        searches.push(new URL(input instanceof Request ? input.url : String(input)).search);
        return new Response(JSON.stringify({ items: [], total: 0 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );
    vi.stubEnv("ORCY_AGENT_ID", "agent");
    vi.stubEnv("ORCY_API_KEY", "key");
    vi.stubEnv("ORCY_REMOTE_KEY", "");
    const client = new KanbanApiClient("http://insights.test");

    await client.getRelevantInsights("h1", ["label:a", "label:b"], 5);
    await client.getRelevantInsights("h1", ["label:a"]);

    expect(searches).toEqual(["?tags=label%3Aa%2Clabel%3Ab&limit=5", "?tags=label%3Aa"]);
  });
});
