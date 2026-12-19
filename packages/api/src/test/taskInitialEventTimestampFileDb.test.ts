import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initDb } from "../db/index.js";
import { taskEvents, taskCreationEnvelopes, taskCreationAttempts } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import { createTaskWithClient, createTaskEventWithClient } from "../repositories/taskPublication.js";
import { prepareTaskPublication } from "../services/taskPublicationPreparation.js";
import { governTaskPublication } from "../services/taskPublicationGovernance.js";
import { publishTaskWithClient } from "../services/taskPublicationCoordinator.js";
const INSTANT = "2026-12-19T12:34:56.789Z";
let dbFile: string, habitatId: string, missionId: string;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(INSTANT));
  dbFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "orcy-task-event-ts-")), "orcy.db");
  await initDb(dbFile);
  habitatId = habitatRepo.createHabitat({ name: "Task Event Timestamp FileDB" }).id;
  const columnId = columnRepo.createColumn({ habitatId, name: "Todo", order: 0, requiresClaim: false }).id;
  missionId = missionRepo.createMission({ habitatId, columnId, title: "m", createdBy: "user-1" }).id;
});
afterEach(() => { vi.useRealTimers(); closeDb(); fs.rmSync(path.dirname(dbFile), { recursive: true, force: true }); });
const eventRow = (id: string) => getDb().select().from(taskEvents).where(eq(taskEvents.id, id)).all()[0];
function publishClone() {
  const db = getDb();
  const prepared = prepareTaskPublication({
    habitatId, targetMissionId: missionId, title: "cloned-file", actor: { type: "human", id: "user-1" }, auditSource: "rest_api",
    causalContext: { root: { type: "request", id: "req-1" } }, initialEventAction: "cloned", cloneSourceTaskId: "clone-source",
  });
  if (prepared.outcome !== "prepared") throw new Error("prepare failed");
  const attemptId = "attempt-cloned-file";
  db.insert(taskCreationAttempts).values({
    id: attemptId, source: "test", sourceScopeKind: "mission", sourceScopeId: missionId, attemptKey: "key-cloned-file",
    requestFingerprint: "fp-cloned-file", publicationKind: "clone", actorType: "human", actorId: "user-1", state: "pending",
  }).run();
  governTaskPublication({ attemptId, tasks: [{ proposal: prepared.proposal, guard: prepared.guard }], db });
  let outcome: ReturnType<typeof publishTaskWithClient> | undefined;
  db.transaction((tx) => { outcome = publishTaskWithClient(tx, { attemptId, proposal: prepared.proposal, guard: prepared.guard, dispatchPlan: [] }); });
  if (outcome?.outcome !== "published") throw new Error("publish failed");
  return outcome.publication.event.id;
}
describe("Task initial event timestamps — production file DB (better-sqlite3)", () => {
  it.each(["created", "cloned"] as const)("persists the pinned instant on a %s event", (action) => {
    const db = getDb();
    let eventId = "";
    if (action === "cloned") eventId = publishClone();
    else db.transaction((tx) => {
      const task = createTaskWithClient(tx, { missionId, title: "created-file", createdBy: "u" });
      eventId = createTaskEventWithClient(tx, { taskId: task.id, actorType: "human", actorId: "user-1", action }).id;
    });
    const row = eventRow(eventId);
    expect(row.action).toBe(action);
    expect(row.timestamp).toBe(INSTANT);
    expect(row.timestamp).not.toBe("(datetime('now'))");
    const envelope = getDb().select().from(taskCreationEnvelopes).where(eq(taskCreationEnvelopes.eventId, eventId)).all()[0];
    if (action === "cloned") expect(envelope.occurredAt).toBe(INSTANT);
  });
});
