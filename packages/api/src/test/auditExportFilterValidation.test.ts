/**
 * `GET /habitats/:id/audit/events` and `/export` refuse `source`, `entityType`, `entityTypes`
 * and `preset` values outside their closed vocabularies on both API prefixes, and keep
 * filtering the accepted values.
 */
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { codeEvidenceGaps, codeEvidenceLinks, effortEntries, pipelineEvents, users } from "../db/schema/index.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as eventRepo from "../repositories/events/index.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as habitatService from "../services/habitatService.js";
import { generateAuditExportContent } from "../services/auditExportService.js";

const PREFIXES = ["/api", "/api/v1"] as const;
const ROUTES = ["events", "export"] as const;
const USER = "u-audit-vocab";

/** Event ids of an events response or a JSON export, sorted so no assertion depends on ordering. */
const idsOf = (body: { events: Array<{ id: string }> } | Array<{ id: string }>) =>
  (Array.isArray(body) ? body : body.events).map((event) => event.id).toSorted();

describe("audit events and export filter vocabulary", () => {
  let app: HttpRuntimeHandle;
  let headers: Record<string, string>;
  let base: string;
  let habitatId: string;
  /** Canonical event id per fixture row. */
  const eventIds: Record<string, string> = {
    effort: "effort_entry:vocab-effort",
    correction: "effort_entry:vocab-correction",
    link: "code_evidence_link:vocab-link",
    gap: "code_evidence_gap:vocab-gap",
    failure: "pipeline_event:vocab-failure",
    success: "pipeline_event:vocab-success",
  };

  const get = (prefix: string, route: (typeof ROUTES)[number], query: string) =>
    app.inject({
      method: "GET",
      url: `${prefix}${base}/${route}?${route === "export" ? "format=json&" : ""}${query}`,
      headers,
    });

  beforeAll(async () => {
    await initTestDb();
    getDb().insert(users).values({ id: USER, username: USER, passwordHash: "h", role: "editor" }).run();
    headers = { authorization: `Bearer ${jwt.sign({ sub: USER, username: USER, role: "editor" }, getJwtSecret(), { issuer: "orcy" })}` };
    const { habitat, columns } = habitatService.createHabitat({ name: "Audit vocabulary", defaultColumns: true });
    const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: columns[0].id, title: "Mission", createdBy: USER });
    const task = taskRepo.createTask({ missionId: mission.id, title: "Task", createdBy: USER });
    habitatId = habitat.id;
    base = `/habitats/${habitat.id}/audit`;

    // One row per filter answer: a webhook-sourced pipeline run that failed and one that succeeded,
    // a logged effort entry with its correction, and a code evidence link with a reported gap.
    const webhookPipeline = { taskId: task.id, provider: "github", repo: "orcy/app", branch: "main", metadata: { audit: { source: "webhook" } } } as const;
    getDb().insert(pipelineEvents).values([
      { ...webhookPipeline, id: "vocab-failure", runId: "run-1", status: "failure" },
      { ...webhookPipeline, id: "vocab-success", runId: "run-2", status: "success" },
    ]).run();
    const loggedEffort = { taskId: task.id, actorType: "human", actorId: USER } as const;
    getDb().insert(effortEntries).values([
      { ...loggedEffort, id: "vocab-effort", minutes: 60, source: "manual" },
      { ...loggedEffort, id: "vocab-correction", minutes: 45, source: "correction_adjustment", correctsEntryId: "vocab-effort" },
    ]).run();
    getDb().insert(codeEvidenceLinks).values({
      id: "vocab-link", targetType: "task", targetId: task.id, evidenceType: "commit", linkSource: "api", linkedByType: "human", linkedById: USER,
    }).run();
    getDb().insert(codeEvidenceGaps).values({
      id: "vocab-gap", targetType: "task", targetId: task.id, reasonCode: "missing_pr", reportedByType: "human", reportedById: USER,
    }).run();
    eventIds.task = `task_event:${eventRepo.createEvent({ taskId: task.id, actorType: "human", actorId: USER, action: "updated" }).id}`;
    eventIds.mission = `mission_event:${eventRepo.createMissionEvent({ missionId: mission.id, actorType: "system", actorId: "status-engine", action: "status_changed" }).id}`;

    app = await createHttpApplication({ logger: false });
    await app.installPluginRoutes([]);
    await app.finalize();
  });

  afterAll(async () => {
    await app?.close();
    closeDb();
  });

  /** Both routes on both prefixes answer `400 VALIDATION_ERROR`. */
  async function expectRefused(query: string) {
    for (const prefix of PREFIXES) {
      for (const route of ROUTES) {
        const response = await get(prefix, route, query);
        const label = `${prefix}/${route}?${query} answered ${response.statusCode}: ${response.body.slice(0, 120)}`;
        expect(response.statusCode, label).toBe(400);
        expect(response.json().code, label).toBe("VALIDATION_ERROR");
      }
    }
  }

  // Values outside the closed vocabulary, which the schemas used to accept and drop.
  it.each([
    "source=bogus", "source=",
    "entityType=bogus", "entityType=",
    "entityTypes=bogus", "entityTypes=task,bogus", "entityTypes=task,", "entityTypes=",
    "preset=bogus", "preset=",
  ])("refuses %s on both routes and both prefixes", expectRefused);

  // Refusals that predate the closed vocabulary.
  it.each([
    "actorType=bogus",
    "source=webhook&source=daemon", "entityType=task&entityType=mission", "entityTypes=task&entityTypes=mission", "preset=failed_pipelines&preset=bogus",
  ])("keeps refusing %s on both routes and both prefixes", expectRefused);

  it.each([
    ["", ["effort", "correction", "link", "gap", "failure", "success", "task", "mission"]],
    ["source=webhook", ["failure", "success"]],
    ["entityType=task", ["task"]],
    ["entityTypes=task,mission", ["task", "mission"]],
    ["entityTypes=%20task%20,%20mission%20", ["task", "mission"]],
    ["preset=effort_corrections", ["correction"]],
    ["preset=code_evidence_changes", ["gap", "link"]],
    ["preset=failed_pipelines", ["failure"]],
    ["actorType=system", ["mission", "failure", "success"]],
  ] as const)("keeps %s filtering the same events on both routes and both prefixes", async (query, rows) => {
    const expected = rows.map((row) => eventIds[row]).toSorted();
    for (const prefix of PREFIXES) {
      const label = `${prefix}?${query}`;
      const events = await get(prefix, "events", query);
      expect(events.statusCode, label).toBe(200);
      expect(idsOf(events.json()), label).toEqual(expected);
      expect(events.json().completenessSummary.totalEvents, label).toBe(expected.length);

      const download = await get(prefix, "export", query);
      expect(download.statusCode, label).toBe(200);
      expect(idsOf(download.json()), label).toEqual(expected);
      expect(download.headers["x-audit-result-truncated"], label).toBe("false");
      expect(download.headers["x-audit-result-partial"], label).toBe("false");
    }
  });

  // The service stays lenient so that a schedule stored with a preset this version does not know keeps exporting.
  it("lets a preset that only an older stored schedule holds select every event", () => {
    const events = JSON.parse(generateAuditExportContent(habitatId, { format: "json", preset: "retired_preset" }));
    expect(idsOf(events)).toEqual(Object.values(eventIds).toSorted());
  });
});
