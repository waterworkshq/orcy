import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { join } from "path";
import { tmpdir } from "os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { eq } from "drizzle-orm";
import { closeDb, getDb, initDb } from "../db/index.js";
import { pluginRuns, taskEvents, taskReviewDecisions } from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as agentRepo from "../repositories/agent.js";
import * as taskRepo from "../repositories/taskCrud.js";
import * as stateMachine from "../repositories/taskStateMachine.js";
import * as reviewerRepo from "../repositories/taskReviewer.js";
import * as reviewRuleRepo from "../repositories/reviewRule.js";
import * as enrollmentRepo from "../repositories/pluginEnrollment.js";
import * as pluginManager from "../plugins/pluginManager.js";
import { approveWithReservation } from "../services/reviewFinalityService.js";

const TASK_REVIEWERS_DDL = `
  CREATE TABLE IF NOT EXISTS task_reviewers (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL,
    reviewer_type TEXT NOT NULL DEFAULT 'human',
    reviewer_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    assigned_at TEXT NOT NULL DEFAULT (datetime('now')),
    reviewed_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_tr_task_reviewer
    ON task_reviewers(task_id, reviewer_id);
`;

function seedTaskWithReviewers(db: DatabaseType, taskId: string, reviewerIds: string[]): void {
  const insert = db.prepare(
    "INSERT INTO task_reviewers (id, task_id, reviewer_id, status) VALUES (?, ?, ?, 'pending')",
  );
  for (const rid of reviewerIds) {
    insert.run(`${taskId}-${rid}`, taskId, rid);
  }
}

describe("Final-approval concurrency (R4 — BEGIN IMMEDIATE serialization)", () => {
  let dbPath: string;

  beforeEach(() => {
    dbPath = join(tmpdir(), `orcy-r4-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
  });

  afterEach(() => {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        rmSync(dbPath + suffix, { force: true });
      } catch {
        // already gone
      }
    }
  });

  function createDb(): DatabaseType {
    const db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    db.exec(TASK_REVIEWERS_DDL);
    return db;
  }

  it("BEGIN IMMEDIATE on connection A blocks BEGIN IMMEDIATE on connection B", () => {
    const dbA = createDb();
    const dbB = new Database(dbPath);
    dbB.pragma("busy_timeout = 0"); // throw immediately on lock contention
    dbB.exec(TASK_REVIEWERS_DDL);
    seedTaskWithReviewers(dbA, "t1", ["ra", "rb"]);

    // A acquires the write lock.
    dbA.exec("BEGIN IMMEDIATE");

    // B cannot acquire it while A holds it — SQLITE_BUSY (immediate throw).
    expect(() => dbB.exec("BEGIN IMMEDIATE")).toThrow(/locked|busy/i);

    // A commits, releasing the lock.
    dbA.exec("COMMIT");

    // B can now acquire it.
    expect(() => dbB.exec("BEGIN IMMEDIATE")).not.toThrow();
    dbB.exec("COMMIT");

    dbA.close();
    dbB.close();
  });

});

describe("production final approval reservation", () => {
  let directory: string;
  let dbPath: string;
  let taskId: string;
  let habitatId: string;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "orcy-final-approval-"));
    dbPath = join(directory, "approvals.db");
    await initDb(dbPath);
    habitatId = habitatRepo.createHabitat({ name: "Approval Habitat" }).id;
    const column = columnRepo.createColumn({ habitatId, name: "Todo" });
    const mission = missionRepo.createMission({
      habitatId, columnId: column.id, title: "Approval Mission", createdBy: "test",
    });
    reviewRuleRepo.create(habitatId, { name: "Two reviewers", requiredReviews: 2 });
    const agentId = agentRepo.createAgent({
      name: "Approval agent", type: "claude-code", domain: "backend",
    }).agent.id;
    taskId = taskRepo.createTask({ missionId: mission.id, title: "Approval Task", createdBy: "test" }).id;
    expect(stateMachine.claimTask(taskId, agentId).success).toBe(true);
    expect(stateMachine.startTask(taskId, agentId)).not.toBeNull();
    expect(stateMachine.submitTask(taskId, agentId, "ready", [])).not.toBeNull();
    reviewerRepo.create(taskId, "human", "reviewer-a");
    reviewerRepo.create(taskId, "human", "reviewer-b");
  });

  afterEach(() => {
    pluginManager.resetPlugins();
    closeDb();
    rmSync(directory, { recursive: true, force: true });
  });

  function approve(reviewerId: string) {
    return approveWithReservation({ taskId, reviewerId, reviewerType: "human" });
  }

  function decisionReviewers() {
    return getDb().select({ reviewerId: taskReviewDecisions.reviewerId }).from(taskReviewDecisions)
      .where(eq(taskReviewDecisions.taskId, taskId)).all().map((row) => row.reviewerId).sort();
  }

  it("records the first approval as partial while the second reviewer is pending", () => {
    expect(approve("reviewer-a").outcome).toBe("recorded_partial");
    expect(decisionReviewers()).toEqual(["reviewer-a"]);
    expect(reviewerRepo.findByTaskAndReviewer(taskId, "reviewer-b", "human")?.status).toBe("pending");
    expect(taskRepo.getTaskById(taskId)?.status).toBe("submitted");
  });

  it("two released approval processes record one partial approval and finalize exactly once", async () => {
    const ipc = { signal: AbortSignal.timeout(10_000) };
    const children = ["reviewer-a", "reviewer-b"].map((reviewerId) => spawn(process.execPath, [
      "--import", "tsx", "--input-type=module", "-e", `
        import { initDb, closeDb } from "./src/db/index.ts";
        import { approveWithReservation } from "./src/services/reviewFinalityService.ts";
        const [path, taskId, reviewerId] = process.argv.slice(1);
        await initDb(path);
        process.once("message", () => {
          try {
            const result = approveWithReservation({ taskId, reviewerId, reviewerType: "human" });
            process.send({ pid: process.pid, outcome: result.outcome });
          } catch (error) {
            process.send({ pid: process.pid, outcome: "error", code: error.code, message: error.message });
          } finally {
            closeDb();
            process.disconnect();
          }
        });
        process.send("ready");
      `, dbPath, taskId, reviewerId,
    ], { cwd: join(import.meta.dirname, "..", ".."), stdio: ["ignore", "ignore", "inherit", "ipc"] }));

    try {
      for (const [ready] of await Promise.all(children.map((child) => once(child, "message", ipc)))) {
        expect(ready).toBe("ready");
      }
      const results = Promise.all(children.map((child) => once(child, "message", ipc)));
      for (const child of children) child.send("approve");
      const replies = (await results).map(([reply]) => reply);
      expect(new Set(replies.map(({ pid }) => pid)).size).toBe(2);
      expect(replies).toEqual(expect.arrayContaining([
        expect.objectContaining({ outcome: "approved" }),
        expect.objectContaining({ outcome: "recorded_partial" }),
      ]));
      expect(decisionReviewers()).toEqual(["reviewer-a", "reviewer-b"]);
      expect(taskRepo.getTaskById(taskId)?.status).toBe("approved");
      const events = getDb().select().from(taskEvents).where(eq(taskEvents.taskId, taskId)).all();
      expect(events.filter((event) => event.action === "approved")).toHaveLength(1);
    } finally {
      await Promise.all(children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exit = once(child, "exit");
        child.kill();
        await exit;
      }));
    }
  }, 15_000);

  it("commits final-approval veto telemetry while leaving the second decision pending", async () => {
    writeFileSync(join(directory, "approval-veto.mjs"), `
      export default {
        manifest: {
          id: 'approval-veto', version: '1.0.0', description: 'Final approval veto fixture',
          contributions: [{ kind: 'lifecycleInterceptor', scope: 'habitat', phase: 'pre',
            event: 'taskApproved', interceptorId: 'block', requires: [], priority: 0 }],
        },
        interceptors: { block: () => ({ allow: false, reason: 'final blocked' }) },
      };
    `);
    pluginManager.setPluginDirectory(directory);
    await pluginManager.loadPlugins();
    enrollmentRepo.create({
      habitatId, pluginId: "approval-veto", contributionId: "block",
      contributionKind: "lifecycleInterceptor", enrolledBy: "test", enabled: 1,
    });
    pluginManager.invalidateEnrollmentCache(habitatId);

    const runs = () => getDb().select().from(pluginRuns)
      .where(eq(pluginRuns.pluginId, "approval-veto")).all();
    expect(approve("reviewer-a").outcome).toBe("recorded_partial");
    expect(runs()).toHaveLength(0);
    expect(approve("reviewer-b")).toMatchObject({ outcome: "vetoed" });
    expect(runs()).toHaveLength(1);
    expect(decisionReviewers()).toEqual(["reviewer-a"]);
    expect(reviewerRepo.findByTaskAndReviewer(taskId, "reviewer-b", "human")?.status).toBe("pending");
    expect(taskRepo.getTaskById(taskId)?.status).toBe("submitted");
  });
});
