import { afterAll, beforeAll, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import { sql } from "drizzle-orm";
import type { MissionStatus, SSEEvent } from "../models/index.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { getMissionEventCountsByPeriods, getMissionEventsByMissionId } from "../repositories/events/event-feature.js";
import { createAgent } from "../repositories/agent.js";
import { createMission, getMissionById } from "../repositories/mission.js";
import { getUserByUsername } from "../repositories/user.js";
import * as pluginManager from "../plugins/pluginManager.js";
import * as habitatService from "../services/habitatService.js";
import * as automationEvents from "../services/automationEventService.js";
import { sseBroadcaster } from "../sse/broadcaster.js";

const STATUSES: readonly MissionStatus[] = ["not_started", "in_progress", "review", "done", "failed"];

/** One PATCH and the state it must leave: a `to` transition, the fields its `updated` event lists, the Mission version afterwards, an error code. */
interface Step {
  to?: [MissionStatus, MissionStatus];
  fields?: string[];
  version: number;
  code?: string;
}
/** A case ends with `agent` when its PATCHes carry a local agent's API key instead of the admin JWT. */
type Caller = "human" | "agent";
type Case = [name: string, seededStatus: MissionStatus, payloads: object[], steps: Step[], caller?: Caller];

const transition = (from: MissionStatus, to: MissionStatus): Step => ({ to: [from, to], version: 2 });

const MATRIX: Case[] = STATUSES.flatMap((from) =>
  STATUSES.map((to): Case => [
    `${from} → ${to}`, from, [{ status: to }],
    [from === to ? { version: 1 } : transition(from, to)],
  ]));

const SEQUENCES: Case[] = [
  ["identical replay adds nothing, whether CAS-guarded, matching or stale", "not_started",
    [{ status: "done", version: 1 }, { status: "done", version: 2 }, { status: "done", version: 99 }, { status: "done" }],
    [transition("not_started", "done"), { version: 2 }, { version: 2, code: "VERSION_CONFLICT" }, { version: 2 }]],
  ["reopen then a second completion counts again", "not_started",
    [{ status: "done" }, { status: "in_progress" }, { status: "done" }],
    [transition("not_started", "done"), { to: ["done", "in_progress"], version: 3 }, { to: ["in_progress", "done"], version: 4 }]],
  ["preserved: an empty body still records updated", "not_started", [{}], [{ fields: [], version: 2 }]],
  ["preserved: metadata only keeps updated listing the supplied keys, version included", "not_started",
    [{ priority: "high", version: 1 }],
    [{ fields: ["priority", "version"], version: 2 }]],
  ["same status plus metadata stays a metadata update", "in_progress",
    [{ status: "in_progress", title: "Renamed" }], [{ fields: ["title"], version: 2 }]],
  ["combined status and metadata records the transition and the fields once", "not_started",
    [{ title: "Renamed", status: "done" }], [{ ...transition("not_started", "done"), fields: ["title"] }]],
  ["agent key: combined status and metadata record both events for the agent, and a replay adds nothing", "not_started",
    [{ title: "Renamed", status: "done" }, { status: "done" }],
    [{ ...transition("not_started", "done"), fields: ["title"] }, { version: 2 }], "agent"],
  ["agent key: metadata only records the agent on updated", "not_started",
    [{ title: "Renamed" }], [{ fields: ["title"], version: 2 }], "agent"],
];

let app: HttpRuntimeHandle;
let humanHeaders: Record<string, string>;
let agentHeaders: Record<string, string>;
let humanId: string;
let agentId: string;

beforeAll(async () => {
  await initTestDb();
  const admin = getUserByUsername("admin")!;
  humanId = admin.id;
  humanHeaders = {
    authorization: `Bearer ${jwt.sign(
      { sub: admin.id, username: admin.username, role: "admin" },
      getJwtSecret(),
      { issuer: "orcy" },
    )}`,
  };
  const agent = createAgent({ name: "Mission PATCH agent", type: "claude-code", domain: "fullstack", capabilities: [] });
  agentId = agent.agent.id;
  agentHeaders = { "x-agent-api-key": agent.plainApiKey };
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes(pluginManager.getPluginRouteCatalog());
  await app.finalize();
});

afterAll(async () => {
  await app?.close();
  closeDb();
});

/** One Habitat per Mission keeps the period count and the published events scoped to one case. */
function seed(seededStatus: MissionStatus) {
  const { habitat, columns } = habitatService.createHabitat({ name: "Mission PATCH status", defaultColumns: true });
  // "Review" is not the terminal column a task-derived `done` would move the Mission to.
  const columnId = columns[2]!.id;
  const mission = createMission({ habitatId: habitat.id, columnId, title: "Mission", createdBy: humanId });
  // Seeded below the service so the Mission starts at version 1 with no history.
  if (seededStatus !== "not_started") getDb().run(sql`UPDATE missions SET status = ${seededStatus} WHERE id = ${mission.id}`);
  return { id: mission.id, habitatId: habitat.id, columnId };
}

/** PATCHes one Mission through the registered app as the given caller and returns what the requests left behind. */
async function patching(mission: ReturnType<typeof seed>, payloads: object[], caller: Caller = "human") {
  const headers = caller === "agent" ? agentHeaders : humanHeaders;
  const sse: SSEEvent[] = [];
  const stop = sseBroadcaster.subscribe(mission.habitatId, (event) => sse.push(event));
  // Call-through spy: waits for the fire-and-forget automation ingestion and records what it received.
  const ingest = vi.spyOn(automationEvents, "ingestEvent");
  try {
    const responses = [];
    for (const payload of payloads) {
      const response = await app.inject({
        method: "PATCH", url: `/api/v1/missions/${mission.id}`, headers, payload,
      });
      responses.push({ status: response.statusCode, version: response.json().mission?.version, code: response.json().code });
    }
    await Promise.all(ingest.mock.results.map((result) => result.value));
    const stored = getMissionById(mission.id)!;
    return {
      responses,
      // Oldest first; a combined write records its two events within one millisecond, so ties sort by action.
      history: getMissionEventsByMissionId(mission.id).events.toReversed().map((event) => ({
        action: event.action,
        actorType: event.actorType,
        actorId: event.actorId,
        fromStatus: event.fromStatus ?? undefined,
        toStatus: event.toStatus ?? undefined,
        changedFields: event.metadata.changedFields,
        reason: event.metadata.reason,
      })).sort((a, b) => a.action.localeCompare(b.action)),
      sse: sse.map((event) => [event.type, event.data]),
      automated: ingest.mock.calls.map(([, event]) => [event.type, event.data]),
      completed: getMissionEventCountsByPeriods(mission.habitatId, [{
        period: "now",
        from: new Date(Date.now() - 3_600_000).toISOString(),
        to: new Date(Date.now() + 3_600_000).toISOString(),
      }]).get("now")!.missionsCompleted,
      row: { status: stored.status, version: stored.version, columnId: stored.columnId, completedAt: stored.completedAt },
    };
  } finally {
    stop();
    ingest.mockRestore();
  }
}

it.each([...MATRIX, ...SEQUENCES])("PATCH status %s", async (_name, seededStatus, payloads, steps, caller = "human") => {
  const mission = seed(seededStatus);
  const out = await patching(mission, payloads, caller);

  // Every event each request must publish, carrying the Mission state that request leaves.
  let status = seededStatus;
  const published: Array<[string, unknown]> = steps.flatMap((step) => {
    status = step.to?.[1] ?? status;
    const updated: [string, unknown] = [
      "mission.updated", expect.objectContaining({ id: mission.id, status, version: step.version }),
    ];
    return step.to
      ? [["mission.status_changed", { missionId: mission.id, fromStatus: step.to[0], toStatus: step.to[1], eventId: expect.any(String) }], updated]
      : step.fields ? [updated] : [];
  });
  const actor = caller === "agent" ? { actorType: "agent", actorId: agentId } : { actorType: "human", actorId: humanId };

  expect.soft(out.responses).toEqual(steps.map((step) => ({
    status: step.code ? 409 : 200, version: step.code ? undefined : step.version, code: step.code,
  })));
  expect.soft(out.history).toEqual([
    ...steps.flatMap((step) => step.to
      ? [{ action: "status_changed", ...actor, fromStatus: step.to[0], toStatus: step.to[1], reason: "manual_edit" }] : []),
    ...steps.flatMap((step) => step.fields ? [{ action: "updated", ...actor, changedFields: step.fields }] : []),
  ]);
  expect.soft(out.sse).toEqual(published);
  expect.soft(out.automated).toEqual(published);
  expect.soft(out.completed).toBe(steps.filter((step) => step.to?.[1] === "done").length);
  expect.soft(out.row).toEqual({ status, version: steps.at(-1)!.version, columnId: mission.columnId, completedAt: null });
});

it("an automation rule on mission.status_changed runs for a manual completion, once for its replay, and not for a metadata update", async () => {
  const mission = seed("not_started");
  const created = await app.inject({
    method: "POST", url: `/api/v1/habitats/${mission.habitatId}/automation-rules`, headers: humanHeaders,
    payload: {
      name: "Mission status changed",
      enabled: true,
      trigger: { type: "event", eventType: "mission.status_changed" },
      actions: [{ type: "notify", recipients: [{ type: "habitat_admins" }], template: "Mission status changed" }],
      cooldownSeconds: 0,
    },
  });
  expect(created.statusCode, created.body).toBe(200);

  const out = await patching(mission, [{ status: "done" }, { status: "done" }, { title: "Renamed" }]);
  const runs = await app.inject({ url: `/api/v1/automation-rules/${created.json().id}/runs`, headers: humanHeaders });
  expect.soft(runs.statusCode, runs.body).toBe(200);
  expect.soft(runs.json().runs).toEqual([expect.objectContaining({
    status: "succeeded",
    targetType: "mission",
    targetId: mission.id,
    actionResults: [expect.objectContaining({ actionType: "notify", status: "succeeded" })],
  })]);
  expect.soft(out.automated.filter(([type]) => type === "mission.status_changed")).toEqual([
    ["mission.status_changed", { missionId: mission.id, fromStatus: "not_started", toStatus: "done", eventId: expect.any(String) }],
  ]);
  expect.soft(out.completed).toBe(1);
});
