/**
 * Audit summary schema-invalid time bounds — REAL assembled HTTP on BOTH
 * served prefixes (`/api/v1` and the deprecated `/api`), against a disposable
 * SQL.js database.
 *
 * Schema failures (repeated keys / non-string query values) return 400
 * `VALIDATION_ERROR` for the whole request, never dropping both bounds and
 * serving the unfiltered Habitat trail. String-bound semantics stay unchanged:
 * empty, malformed, date-only, offsetless and impossible-date strings keep
 * 200 text-order behavior from #699.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { taskEvents, users } from "../db/schema/index.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import * as habitatService from "../services/habitatService.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";

const PREFIXES = ["/api/v1", "/api"] as const;
const SINCE = "2020-01-01T00:05:00.000Z";
const UNTIL = "2020-01-01T00:05:00.000Z";
const OTHER = "2020-01-01T00:07:00.000Z";

let app: HttpRuntimeHandle;
let habitatId: string;
let headers: Record<string, string>;

beforeAll(async () => {
  await initTestDb();
  const now = new Date().toISOString();
  getDb().insert(users).values({
    id: "summary-user",
    username: "summary-user",
    passwordHash: "hash",
    displayName: "Summary User",
    role: "admin",
    createdAt: now,
    updatedAt: now,
  }).run();
  const { habitat, columns } = habitatService.createHabitat({
    name: "Audit summary schema bounds",
    defaultColumns: true,
  });
  habitatId = habitat.id;
  const mission = missionRepo.createMission({
    habitatId,
    columnId: columns[0].id,
    title: "Mission",
    createdBy: "summary-user",
  });
  const task = taskRepo.createTask({ missionId: mission.id, title: "Task", createdBy: "summary-user" });
  for (const [name, timestamp] of [
    ["early", "2020-01-01T00:00:00.000Z"],
    ["late", "2020-01-01T00:10:00.000Z"],
  ] as const) {
    getDb().insert(taskEvents).values({
      id: `summary-bounds-${name}`,
      taskId: task.id,
      actorType: "human",
      actorId: "summary-user",
      action: "updated",
      timestamp,
    }).run();
  }
  headers = {
    authorization: `Bearer ${jwt.sign(
      { sub: "summary-user", username: "summary-user", role: "admin" },
      getJwtSecret(),
      { expiresIn: "1h", issuer: "orcy" },
    )}`,
  };
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
});

afterAll(async () => {
  await app?.close();
  closeDb();
});

function summaryUrl(prefix: string, query = ""): string {
  return `${prefix}/habitats/${habitatId}/audit/summary${query ? `?${query}` : ""}`;
}

async function get(url: string) {
  return app.inject({ method: "GET", url, headers });
}

const q = (key: string, value: string) => `${key}=${encodeURIComponent(value)}`;

describe("audit summary schema-invalid bounds reject on both prefixes", () => {
  it.each(PREFIXES)("%s rejects repeated and mixed-invalid bounds with 400 VALIDATION_ERROR", async (prefix) => {
    const cases: Array<[string, string]> = [
      ["repeated since", `${q("since", SINCE)}&${q("since", OTHER)}`],
      ["repeated until", `${q("until", UNTIL)}&${q("until", OTHER)}`],
      ["triple repeated since", `${q("since", SINCE)}&${q("since", OTHER)}&${q("since", UNTIL)}`],
      ["mixed valid since + repeated until", `${q("since", SINCE)}&${q("until", UNTIL)}&${q("until", OTHER)}`],
      ["mixed repeated since + valid until", `${q("since", SINCE)}&${q("since", OTHER)}&${q("until", UNTIL)}`],
    ];
    for (const [label, query] of cases) {
      const response = await get(summaryUrl(prefix, query));
      expect(response.statusCode, `${prefix} ${label}`).toBe(400);
      const body = response.json();
      expect(body.code, `${prefix} ${label}`).toBe("VALIDATION_ERROR");
      expect(body.error, `${prefix} ${label}`).toBe("Invalid query");
      expect(body, `${prefix} ${label}`).not.toHaveProperty("totalEvents");
    }
  });

  it.each(PREFIXES)("%s keeps no-bound, single-valid-bound and string-bound controls unchanged", async (prefix) => {
    const controls: Array<[string, string, number]> = [
      ["no bound", "", 2],
      ["single valid since", q("since", SINCE), 1],
      ["single valid until", q("until", UNTIL), 1],
      ["single valid both", `${q("since", SINCE)}&${q("until", UNTIL)}`, 0],
      ["empty since", q("since", ""), 2],
      ["empty until", q("until", ""), 2],
      ["malformed since", q("since", "not-a-date"), 0],
      ["malformed until", q("until", "not-a-date"), 2],
      ["date-only since", q("since", "2020-01-01"), 2],
      ["date-only until", q("until", "2020-01-01"), 0],
      ["offsetless since", q("since", "2020-01-01T00:10:00"), 1],
      ["offsetless until", q("until", "2020-01-01T00:10:00"), 1],
      ["impossible calendar since", q("since", "2020-02-31T00:00:00.000Z"), 0],
      ["impossible calendar until", q("until", "2020-02-31T00:00:00.000Z"), 2],
    ];
    for (const [label, query, totalEvents] of controls) {
      const response = await get(summaryUrl(prefix, query));
      expect(response.statusCode, `${prefix} ${label}`).toBe(200);
      expect(response.json().totalEvents, `${prefix} ${label}`).toBe(totalEvents);
    }
  });

  it.each(PREFIXES)("%s keeps events/export schema-invalid bound rejection", async (prefix) => {
    const repeated = `${q("since", SINCE)}&${q("since", OTHER)}`;
    const events = await get(`${prefix}/habitats/${habitatId}/audit/events?${repeated}`);
    expect(events.statusCode).toBe(400);
    expect(events.json().code).toBe("VALIDATION_ERROR");
    const exported = await get(`${prefix}/habitats/${habitatId}/audit/export?format=json&${repeated}`);
    expect(exported.statusCode).toBe(400);
    expect(exported.json().code).toBe("VALIDATION_ERROR");
  });
});
