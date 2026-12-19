/**
 * Query-count control for the prioritization evaluator's Mission fallback —
 * on the production driver (better-sqlite3, file-backed): `evaluateRules`
 * hands its active Tasks to `buildEvaluationContext`, whose fallback must
 * read their Missions in one statement per 500-id batch, never one point
 * read per Mission. Statements are counted on the real connection by
 * spying on `$client.prepare` for the duration of the call.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initDb, closeDb, getDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import { buildEvaluationContext } from "../services/prioritizationService.js";
import type { EvaluationContext } from "../services/prioritizationService.js";
import type { Task } from "../models/index.js";
import { makeTask } from "./factories/index.js";

let dir: string;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "orcy-prio-mission-"));
  await initDb(path.join(dir, "orcy.db"));
}, 60_000);

afterAll(() => {
  closeDb();
  fs.rmSync(dir, { recursive: true, force: true });
});

function seedMissions(count: number): string[] {
  const habitat = habitatRepo.createHabitat({ name: `Prio ${count}` });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Backlog", order: 0, requiresClaim: false });
  return Array.from({ length: count }, (_, i) =>
    missionRepo.createMission({ habitatId: habitat.id, columnId: column.id, title: `M${i}`, createdBy: "human", displayOrder: i }).id,
  );
}

function countMissionReads(tasks: Task[]): { ctx: EvaluationContext; reads: string[]; pointCalls: number } {
  const sqlite = (getDb() as unknown as { $client: import("better-sqlite3").Database }).$client;
  const prepare = vi.spyOn(sqlite, "prepare");
  const point = vi.spyOn(missionRepo, "getMissionById");
  prepare.mockClear();
  point.mockClear();
  let ctx: EvaluationContext | undefined;
  let reads: string[] = [];
  let pointCalls = 0;
  try {
    ctx = buildEvaluationContext(tasks);
  } finally {
    reads = prepare.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('from "missions"'));
    pointCalls = point.mock.calls.length;
    prepare.mockRestore();
    point.mockRestore();
  }
  return { ctx: ctx!, reads, pointCalls };
}

describe("prioritization Mission batch reads (file DB)", () => {
  it("reads four Missions under eight Tasks in one statement, with no point reads", () => {
    const missionIds = seedMissions(4);
    const tasks = missionIds.flatMap((missionId) => [makeTask({ missionId }), makeTask({ missionId })]);
    const { ctx, reads, pointCalls } = countMissionReads(tasks);
    expect(pointCalls).toBe(0);
    expect(reads).toHaveLength(1);
    expect(ctx.missionMap.size).toBe(4);
    for (const id of missionIds) expect(ctx.missionMap.get(id)?.id).toBe(id);
  });

  it("reads no Missions when there are no Tasks to evaluate", () => {
    const { reads, pointCalls } = countMissionReads([]);
    expect(reads).toHaveLength(0);
    expect(pointCalls).toBe(0);
  }, 60_000);

  it("reads 501 Missions in two statements", () => {
    const missionIds = seedMissions(501);
    const tasks = missionIds.map((missionId) => makeTask({ missionId }));
    const { ctx, reads, pointCalls } = countMissionReads(tasks);
    expect(pointCalls).toBe(0);
    expect(reads).toHaveLength(2);
    expect(ctx.missionMap.size).toBe(501);
  }, 60_000);
});
