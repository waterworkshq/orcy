import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initDb } from "../db/index.js";
import { taskCreationAttempts, taskSubtasks } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import { createTaskWithClient, createSubtaskWithClient } from "../repositories/taskPublication.js";
import { applySubtasks, subtasksHandler } from "../services/importManifest/domainHandlers/subtasks.js";
import { createIdentityMap, type ManifestContext } from "../services/importManifest/domainHandler.js";
import { prepareTaskPublication } from "../services/taskPublicationPreparation.js";
import { governTaskPublication } from "../services/taskPublicationGovernance.js";
import { publishTaskWithClient } from "../services/taskPublicationCoordinator.js";
const INSTANT = "2026-12-19T12:34:56.789Z";
let dbFile: string, habitatId: string, missionId: string;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date(INSTANT));
  dbFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "orcy-subtask-ts-")), "orcy.db"); await initDb(dbFile);
  habitatId = habitatRepo.createHabitat({ name: "Subtask Timestamp FileDB" }).id;
  const columnId = columnRepo.createColumn({ habitatId, name: "Todo", order: 0, requiresClaim: false }).id;
  missionId = missionRepo.createMission({ habitatId, columnId, title: "m", createdBy: "user-1" }).id;
});
afterEach(() => { vi.useRealTimers(); closeDb(); fs.rmSync(path.dirname(dbFile), { recursive: true, force: true }); });
const subtaskRow = (id: string) => getDb().select().from(taskSubtasks).where(eq(taskSubtasks.id, id)).all()[0];
const expectPinned = (row: { createdAt: string; updatedAt: string }) => {
  expect(row).toMatchObject({ createdAt: INSTANT, updatedAt: INSTANT }); expect([row.createdAt, row.updatedAt]).not.toContain("(datetime('now'))");
};
describe("Subtask timestamps — production file DB (better-sqlite3)", () => {
  it("persists the pinned instant from the primitive on a transaction", () => {
    const subtaskId = getDb().transaction((tx) => {
      const task = createTaskWithClient(tx, { missionId, title: "primitive-parent", createdBy: "u" });
      return createSubtaskWithClient(tx, { taskId: task.id, title: "child", order: 0 }).id;
    });
    expectPinned(subtaskRow(subtaskId));
  });
  it("persists the pinned instant through publishTaskWithClient", () => {
    const db = getDb(), prepared = prepareTaskPublication({
      habitatId, targetMissionId: missionId, title: "published-parent", subtasks: [{ title: "published-child", order: 0 }], actor: { type: "human", id: "user-1" }, auditSource: "rest_api",
      causalContext: { root: { type: "request", id: "req-1" } }, initialEventAction: "created",
    });
    if (prepared.outcome !== "prepared") throw new Error("prepare failed");
    db.insert(taskCreationAttempts).values({
      id: "attempt-subtask-ts", source: "test", sourceScopeKind: "mission", sourceScopeId: missionId, attemptKey: "key-subtask-ts", requestFingerprint: "fp-subtask-ts", publicationKind: "create", actorType: "human", actorId: "user-1", state: "pending",
    }).run();
    governTaskPublication({ attemptId: "attempt-subtask-ts", tasks: [{ proposal: prepared.proposal, guard: prepared.guard }], db });
    const outcome = db.transaction((tx) => publishTaskWithClient(tx, { attemptId: "attempt-subtask-ts", proposal: prepared.proposal, guard: prepared.guard, dispatchPlan: [] }));
    if (outcome.outcome !== "published") throw new Error("publish failed");
    expectPinned(subtaskRow(outcome.publication.subtasks[0].id));
  });
  it("persists the pinned instant through applySubtasks", () => {
    const db = getDb(), taskServerId = createTaskWithClient(db, { missionId, title: "Parent", createdBy: "import" }).id;
    const idMap = createIdentityMap(), ctx: ManifestContext = { habitatId: null, mode: "new", identityPolicy: "remap", existingHabitatSnapshot: null, actor: { type: "human", id: "user-1" }, auditSource: "rest_api" };
    const v = subtasksHandler.validate({ disposition: "replace", data: [{ sourceId: "st-1", taskSourceId: "task-1", title: "Sub A", order: 0, completed: false, assigneeId: null }] }, ctx, idMap);
    if (!v.ok) throw new Error("validate failed");
    const prepared = subtasksHandler.prepare(v.validated, ctx, idMap); idMap.sourceToServer.set("task-1", taskServerId);
    const resolved = subtasksHandler.resolveReferences(prepared, ctx, idMap);
    if (!resolved.ok) throw new Error("resolve failed");
    const committed = db.transaction((tx) => applySubtasks(tx as never, resolved.resolved, { mode: "new", targetHabitatId: "any", identityMap: idMap, existingHabitatSnapshot: null }).committedServerIds);
    expectPinned(subtaskRow(committed[0]));
  });
});
