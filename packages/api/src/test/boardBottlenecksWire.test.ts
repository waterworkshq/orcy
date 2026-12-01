/**
 * Served-contract guard for `GET /habitats/:habitatId/bottlenecks` (#388).
 *
 * The Habitat-scoped Dashboard read `findings` from this route while the served
 * payload has always been `{ habitatId, days, generatedAt, bottlenecks, warnings }`.
 * The mounted panel therefore crashed as soon as scoped data arrived. This
 * test pins the real authenticated Fastify response over a disposable SQL.js
 * database for a populated Habitat and an empty one.
 *
 * `fixtures/bottleneckResponses.json` is the SAME document the mounted UI test
 * feeds to the Dashboard (`packages/ui/src/test/DashboardBottlenecks.test.tsx`),
 * so the wire wrapper, the item shape, and the scope fields cannot drift apart
 * again without one side failing.
 */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import jwt from "jsonwebtoken";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { taskEvents, users } from "../db/schema/index.js";
import { registerErrorHandler } from "../errors/plugin.js";
import { setJwtSecret } from "../middleware/jwt-verification.js";
import { habitatAnalyticsRoutes } from "../routes/board-analytics.js";
import * as agentRepo from "../repositories/agent.js";
import * as columnRepo from "../repositories/column.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as memberRepo from "../repositories/teamMember.js";
import * as missionRepo from "../repositories/mission.js";
import * as orgRepo from "../repositories/organization.js";
import * as taskRepo from "../repositories/task.js";
import * as teamRepo from "../repositories/team.js";

/** Test-only signing key — never the runtime fallback, and never the ambient `JWT_SECRET`. */
const TEST_JWT_SECRET = randomBytes(32).toString("hex");
const NOW = "2026-06-05T12:00:00.000Z";

/** ISO timestamp a whole number of days before the frozen clock. */
function daysAgo(days: number): string {
  return new Date(new Date(NOW).getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

interface WireWarning {
  code: string;
  message: string;
  severity: "info" | "warning" | "critical";
}

interface WireBottleneck {
  columnId?: string;
  columnName?: string;
  missionId?: string;
  severity: "low" | "medium" | "high" | "critical";
  signal: "dwell_time" | "wip_exceeded" | "blocked_dependencies";
  confidence: "high" | "medium" | "low" | "insufficient_data";
  summary: string;
  evidence: Record<string, unknown>;
  recommendation: string;
}

interface WireResponse {
  habitatId: string;
  days: number;
  generatedAt: string;
  bottlenecks: WireBottleneck[];
  warnings: WireWarning[];
}

const FIXTURE = JSON.parse(
  readFileSync(path.join(import.meta.dirname, "fixtures", "bottleneckResponses.json"), "utf8"),
) as { populated: WireResponse; empty: WireResponse };

const token = (id: string) => jwt.sign({ sub: id, username: id, role: "editor" }, TEST_JWT_SECRET, { issuer: "orcy" });

/** Fail the contract if the route omits `generatedAt` or serves anything other than a canonical UTC ISO timestamp. */
function requireIsoTimestamp(value: unknown): void {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new Error(`Expected generatedAt to be a canonical ISO timestamp, received ${String(value)}`);
  }
}

/** Replace the unpredictable identifiers so the whole served document can be compared with the committed fixture. */
function normalize(response: WireResponse, habitatId: string, columnId?: string): WireResponse {
  requireIsoTimestamp(response.generatedAt);
  return {
    ...response,
    habitatId: response.habitatId === habitatId ? "__HABITAT_ID__" : response.habitatId,
    generatedAt: "__GENERATED_AT__",
    bottlenecks: response.bottlenecks.map((item) => ({
      ...item,
      ...(columnId !== undefined && item.columnId === columnId ? { columnId: "__COLUMN_ID__" } : {}),
    })),
  };
}

describe("GET /habitats/:habitatId/bottlenecks served contract", () => {
  let app: FastifyInstance;
  let populatedHabitatId: string;
  let populatedTodoColumnId: string;
  let populatedColumnId: string;
  let emptyHabitatId: string;
  let agentKey: string;

  beforeEach(async () => {
    await initTestDb();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
    setJwtSecret(TEST_JWT_SECRET);

    const now = new Date().toISOString();
    for (const id of ["member", "outsider"]) {
      getDb()
        .insert(users)
        .values({ id, username: id, displayName: id, passwordHash: "hash", role: "editor", createdAt: now, updatedAt: now })
        .run();
    }

    const org = orgRepo.createOrganization({ name: "Wire Org", slug: "wire-org" });
    const team = teamRepo.createTeam({ organizationId: org.id, name: "Wire Team", slug: "wire-team" });
    memberRepo.addMember({ teamId: team.id, userId: "member", role: "member" });

    const populated = habitatRepo.createHabitat({ name: "Populated Habitat", teamId: team.id });
    populatedHabitatId = populated.id;
    populatedTodoColumnId = columnRepo.createColumn({ habitatId: populated.id, name: "Todo", order: 0 }).id;
    populatedColumnId = columnRepo.createColumn({
      habitatId: populated.id,
      name: "Doing",
      order: 1,
      wipLimit: 1,
    }).id;
    for (const title of ["Mission One", "Mission Two"]) {
      missionRepo.createMission({
        habitatId: populated.id,
        columnId: populatedColumnId,
        title,
        createdBy: "user-1",
      });
    }

    emptyHabitatId = habitatRepo.createHabitat({ name: "Empty Habitat", teamId: team.id }).id;
    agentKey = agentRepo.createAgent({ name: "wire-agent", type: "codex", domain: "ops" }).plainApiKey;

    app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await registerErrorHandler(app);
    await app.register(habitatAnalyticsRoutes, { prefix: "/api" });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.useRealTimers();
    closeDb();
  });

  it("serves the mounted Dashboard wrapper and item shape for a populated Habitat", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/habitats/${populatedHabitatId}/bottlenecks?days=30`,
      headers: { authorization: `Bearer ${token("member")}` },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as WireResponse;
    expect(body.habitatId).toBe(populatedHabitatId);
    expect(body.days).toBe(30);
    expect(normalize(body, populatedHabitatId, populatedColumnId)).toEqual(FIXTURE.populated);
  });

  it("keeps the empty wrapper empty for a Habitat with no bottleneck findings", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/habitats/${emptyHabitatId}/bottlenecks?days=30`,
      headers: { authorization: `Bearer ${token("member")}` },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as WireResponse;
    expect(body.habitatId).toBe(emptyHabitatId);
    expect(body.days).toBe(30);
    expect(normalize(body, emptyHabitatId)).toEqual(FIXTURE.empty);
    expect(body.bottlenecks).toEqual([]);
  });

  it("scopes the wrapper to the requested Habitat and period", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/habitats/${populatedHabitatId}/bottlenecks?days=7`,
      headers: { authorization: `Bearer ${token("member")}` },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as WireResponse;
    expect(body.habitatId).toBe(populatedHabitatId);
    expect(body.days).toBe(7);
    expect(normalize(body, populatedHabitatId, populatedColumnId)).toEqual({
      ...FIXTURE.populated,
      days: 7,
    });
  });

  it("applies the requested lookback window to the served findings", async () => {
    const doneColumnId = columnRepo.createColumn({ habitatId: populatedHabitatId, name: "Done", order: 2 }).id;
    const windowMission = missionRepo.createMission({
      habitatId: populatedHabitatId,
      columnId: populatedColumnId,
      title: "Window Mission",
      createdBy: "user-1",
    });

    // Three finished 48h dwell samples live 21-25 days ago: inside the 30-day
    // lookback (60-day event window) and outside the 7-day lookback (14 days).
    for (let index = 0; index < 3; index += 1) {
      const task = taskRepo.createTask({
        missionId: windowMission.id,
        title: `Window Task ${index}`,
        priority: "medium",
        createdBy: "user-1",
      });
      const events = [
        { fromColumnId: null, toColumnId: populatedTodoColumnId, timestamp: daysAgo(25) },
        { fromColumnId: populatedTodoColumnId, toColumnId: populatedColumnId, timestamp: daysAgo(23) },
        { fromColumnId: populatedColumnId, toColumnId: doneColumnId, timestamp: daysAgo(21) },
      ];
      for (const [eventIndex, event] of events.entries()) {
        getDb()
          .insert(taskEvents)
          .values({
            id: `window-${index}-${eventIndex}`,
            taskId: task.id,
            actorType: "human",
            actorId: "user-1",
            action: "moved",
            ...event,
            fromStatus: null,
            toStatus: null,
            metadata: {},
          })
          .run();
      }
    }

    const [shortWindow, longWindow] = await Promise.all([
      app.inject({
        method: "GET",
        url: `/api/habitats/${populatedHabitatId}/bottlenecks?days=7`,
        headers: { authorization: `Bearer ${token("member")}` },
      }),
      app.inject({
        method: "GET",
        url: `/api/habitats/${populatedHabitatId}/bottlenecks?days=30`,
        headers: { authorization: `Bearer ${token("member")}` },
      }),
    ]);

    expect(shortWindow.statusCode).toBe(200);
    expect(longWindow.statusCode).toBe(200);
    const shortBody = shortWindow.json() as WireResponse;
    const longBody = longWindow.json() as WireResponse;

    expect(shortBody.bottlenecks.map((item) => item.signal)).toEqual(["wip_exceeded"]);
    const longDwell = longBody.bottlenecks.filter((item) => item.signal === "dwell_time");
    expect(longDwell.map((item) => item.columnId)).toEqual([populatedTodoColumnId, populatedColumnId]);
    expect(longDwell.every((item) => item.severity === "medium")).toBe(true);
    expect(shortBody.warnings.some((warning) => warning.message.startsWith("Column Done"))).toBe(true);
    expect(longBody.warnings.some((warning) => warning.message.startsWith("Column Done"))).toBe(true);
    expect(shortBody.warnings.some((warning) => warning.message.startsWith("Column Todo"))).toBe(true);
    expect(longBody.warnings.some((warning) => warning.message.startsWith("Column Todo"))).toBe(false);
  });

  it("serves the same wrapper to an authenticated agent", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/habitats/${populatedHabitatId}/bottlenecks?days=30`,
      headers: { "x-agent-api-key": agentKey },
    });

    expect(response.statusCode).toBe(200);
    const body = response.json() as WireResponse;
    expect(normalize(body, populatedHabitatId, populatedColumnId)).toEqual(FIXTURE.populated);
  });

  it("keeps the tenant boundary intact for a human outside the Habitat team", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/habitats/${populatedHabitatId}/bottlenecks?days=30`,
      headers: { authorization: `Bearer ${token("outsider")}` },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: "BOARD_ACCESS_DENIED" });
  });
});
