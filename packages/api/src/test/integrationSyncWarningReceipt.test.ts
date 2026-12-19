import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// @ts-ignore TS6059: exercise the registered Linear plugin adapter in this integration test
import linearPlugin from "../../../../plugins/integration-linear/index.js";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import { columns as columnsTable, habitats, missionEvents, tasks } from "../db/schema/index.js";
import { eq } from "drizzle-orm";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as connectionRepo from "../repositories/integrationConnection.js";
import * as missionRepo from "../repositories/mission.js";
import * as linkRepo from "../repositories/externalIssueLink.js";
import * as syncRunRepo from "../repositories/integrationSyncRun.js";
import * as taskRepo from "../repositories/task.js";
import { integrationSyncCollector } from "../services/auditProjection/integrationSyncCollector.js";
import { syncConnection, syncExternalIssue } from "../services/integrations/syncService.js";
import type { LinearIssueNode } from "../services/integrations/linearAdapter.js";
import type { IssueProviderAdapter } from "../services/integrations/types.js";
import type { ExternalIssue } from "@orcy/shared";

const missionMockState = vi.hoisted(() => ({ failVersionedOnce: false }));
vi.mock("../repositories/mission.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../repositories/mission.js")>();
  return {
    ...actual,
    updateMission: ((...args: any[]) => {
      if (missionMockState.failVersionedOnce && args[2] !== undefined) {
        missionMockState.failVersionedOnce = false;
        return { success: false, versionMismatch: true, currentVersion: (args[2] as number) + 1 };
      }
      return (actual.updateMission as any)(...args);
    }) as typeof actual.updateMission,
  };
});

let habitatId: string;
let columnId: string;
let githubConnectionId: string;
let linearConnectionId: string;

const linearAdapter = linearPlugin.providers!.linear as unknown as IssueProviderAdapter;

function makeGitHubIssue(overrides: Partial<ExternalIssue> = {}): ExternalIssue {
  return {
    provider: "github",
    externalId: "gh-101",
    externalKey: "acme/repo#101",
    title: "Guarded issue",
    body: "Details",
    status: "open",
    labels: ["bug"],
    url: "https://github.com/acme/repo/issues/101",
    updatedAt: "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

const eventsFor = (missionId: string) =>
  getDb().select().from(missionEvents).where(eq(missionEvents.missionId, missionId)).all();
const removalEvents = (missionId: string, linkId: string) =>
  eventsFor(missionId).filter((e) => e.action === "updated" &&
    (e.metadata as any)?.externalIssueLinkId === linkId &&
    JSON.stringify((e.metadata as any)?.changedFields) === JSON.stringify(["labels"]) &&
    !(e.metadata as any)?.externalStatus);

function setupGuarded(overrides: Partial<ExternalIssue> = {}, handPlaced = false, doneBeforeClose = false) {
  const conn = connectionRepo.getById(githubConnectionId)!;
  const created = syncExternalIssue(conn, makeGitHubIssue(overrides));
  const task = taskRepo.createTask({ missionId: created.missionId, title: "Active task", createdBy: "tester" });
  if (doneBeforeClose) missionRepo.updateMission(created.missionId, { status: "done" });
  if (handPlaced) {
    const m = missionRepo.getMissionById(created.missionId)!;
    missionRepo.updateMission(created.missionId, { labels: [...m.labels, "external-closed"] });
  }
  const closedIssue = makeGitHubIssue({ ...overrides, status: "closed", updatedAt: "2026-01-03T00:00:00Z" });
  return { conn, created, task, closedIssue, first: syncExternalIssue(conn, closedIssue) };
}

function makeGitHubAdapter(issues: ExternalIssue[]): IssueProviderAdapter {
  return {
    provider: "github",
    listIssues: async () => issues,
    getIssue: async () => null,
  };
}

function makeLinearNode(
  id: string,
  state: { name: string; type: string },
  overrides: Partial<LinearIssueNode> = {},
): LinearIssueNode {
  return {
    id,
    identifier: `ORC-${id}`,
    title: `Linear ${id}`,
    description: "Linear body",
    state,
    priority: null,
    estimate: null,
    assignee: null,
    creator: null,
    labels: null,
    project: null,
    cycle: null,
    url: `https://linear.app/test/${id}`,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-02T00:00:00Z",
    ...overrides,
  };
}

function stubLinearFetch(nodes: LinearIssueNode[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          team: {
            name: "Test",
            issues: {
              nodes,
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      }),
    }),
  );
}

beforeEach(async () => {
  missionMockState.failVersionedOnce = false;
  await initTestDb();
  const db = getDb();
  db.delete(tasks).run();
  db.delete(columnsTable).run();
  db.delete(habitats).run();

  const habitat = habitatRepo.createHabitat({ name: "Receipt Test Habitat" });
  habitatId = habitat.id;
  columnId = columnRepo.createColumn({
    habitatId,
    name: "Todo",
    order: 0,
    requiresClaim: false,
  }).id;

  githubConnectionId = connectionRepo.create({
    habitatId,
    provider: "github",
    name: "GitHub",
    authMethod: "pat",
    accessToken: "ghp_synthetic",
    repositoryOwner: "acme",
    repositoryName: "repo",
    autoImport: true,
    pullEnabled: true,
    createdBy: "tester",
  }).id;

  linearConnectionId = connectionRepo.create({
    habitatId,
    provider: "linear",
    name: "Linear",
    authMethod: "api_key",
    accessToken: "lin_synthetic",
    teamId: "team-1",
    pullEnabled: true,
    createdBy: "tester",
  }).id;
});

afterEach(() => {
  vi.unstubAllGlobals();
  closeDb();
});

describe("integration sync warning receipts", () => {
  it("preserves ordinary replay updates and their audit events", () => {
    const conn = connectionRepo.getById(githubConnectionId)!;
    const issue = makeGitHubIssue();
    const created = syncExternalIssue(conn, issue);
    const events = () => getDb().select().from(missionEvents)
      .where(eq(missionEvents.missionId, created.missionId)).all();

    const beforeOpen = events().length;
    expect(syncExternalIssue(conn, issue).action).toBe("updated");
    expect(events().slice(beforeOpen).map((event) => event.action)).toEqual(["updated"]);

    const closed = { ...issue, status: "closed" as const };
    const beforeClose = events().length;
    expect(syncExternalIssue(conn, closed).action).toBe("closed");
    expect(events().slice(beforeClose).map((event) => event.action)).toEqual(["status_changed"]);
    const beforeClosedReplay = events().length;
    expect(syncExternalIssue(conn, closed).action).toBe("skipped");
    expect(events().slice(beforeClosedReplay)).toEqual([]);
  });

  it("counts an ordinary close once and refreshes provider label ownership on closed replays", async () => {
    const sync = async (issue: ExternalIssue) => {
      const result = await syncConnection(githubConnectionId, "manual", makeGitHubAdapter([issue]));
      expect(syncRunRepo.getById(result.syncRunId)).toMatchObject({
        createdCount: result.createdCount, updatedCount: result.updatedCount,
        skippedCount: result.skippedCount, failedCount: result.failedCount,
      });
      return result;
    };
    const closed = (o: Partial<ExternalIssue> = {}) => makeGitHubIssue({ status: "closed", ...o });
    await sync(makeGitHubIssue());
    const missionId = missionRepo.getMissionsByHabitatId(habitatId).missions[0].id;
    const task = taskRepo.createTask({ missionId, title: "Done task", createdBy: "tester" });
    getDb().update(tasks).set({ status: "done" }).where(eq(tasks.id, task.id)).run();
    missionRepo.updateMission(missionId, {
      labels: ["bug", "local-only", "triage", "external:github"],
    });
    const events = () => getDb().select().from(missionEvents)
      .where(eq(missionEvents.missionId, missionId)).all();
    const link = () => linkRepo.listByMissionId(missionId)[0];
    const mission = () => missionRepo.getMissionById(missionId)!;
    const statusBefore = mission().status;

    // First ordinary close: one update, one status transition, snapshot stored.
    let before = events().length;
    expect(await sync(closed())).toMatchObject({ updatedCount: 1, skippedCount: 0 });
    expect(mission().status).toBe("done");
    expect(link().providerLabels).toEqual(["bug"]);
    const closedEvents = events().slice(before);
    expect(closedEvents.map((e) => e.action)).toEqual(["status_changed"]);
    expect(closedEvents[0]).toMatchObject({ fromStatus: statusBefore, toStatus: "done" });

    // Identical replay: skip in both receipts, no Mission or link write, no event.
    const missionBefore = mission();
    const linkBefore = link();
    before = events().length;
    expect(await sync(closed())).toMatchObject({ updatedCount: 0, skippedCount: 1 });
    expect(events().length).toBe(before);
    expect(mission()).toEqual(missionBefore);
    expect(link()).toEqual(linkBefore);

    // Changed title on the done Mission: one update, no new status event.
    before = events().length;
    expect(await sync(closed({ title: "Renamed while closed" })))
      .toMatchObject({ updatedCount: 1, skippedCount: 0 });
    expect(mission().title).toBe("Renamed while closed");
    expect(events().slice(before).map((e) => e.action)).toEqual(["updated"]);

    // Provider adds a label while closed: appears once, snapshot holds it; replay skips.
    const labeled = closed({ title: "Renamed while closed", labels: ["bug", "wontfix"] });
    expect(await sync(labeled)).toMatchObject({ updatedCount: 1, skippedCount: 0 });
    expect(mission().labels.filter((l) => l === "wontfix")).toHaveLength(1);
    expect(link().providerLabels).toEqual(["bug", "wontfix"]);
    expect(await sync(labeled)).toMatchObject({ updatedCount: 0, skippedCount: 1 });

    // Provider removes it: gone from Mission and snapshot; Orcy-only label and marker stay.
    const unlabeled = closed({ title: "Renamed while closed" });
    expect(await sync(unlabeled)).toMatchObject({ updatedCount: 1, skippedCount: 0 });
    expect(mission().labels).not.toContain("wontfix");
    expect(mission().labels).toEqual(expect.arrayContaining(["local-only", "external:github"]));
    expect(link().providerLabels).toEqual(["bug"]);

    // Ownership-only change: displayed labels unchanged, snapshot stored, counts as update.
    const owned = closed({ title: "Renamed while closed", labels: ["bug", "triage"] });
    const labelsBefore = mission().labels;
    before = events().length;
    expect(await sync(owned)).toMatchObject({ updatedCount: 1, skippedCount: 0 });
    expect(new Set(mission().labels)).toEqual(new Set(labelsBefore));
    expect(link().providerLabels).toEqual(["bug", "triage"]);
    expect(events().length).toBe(before);
    expect(await sync(owned)).toMatchObject({ updatedCount: 0, skippedCount: 1 });

    // Provider later drops that label: the Mission loses it.
    expect(await sync(unlabeled)).toMatchObject({ updatedCount: 1, skippedCount: 0 });
    expect(mission().labels).not.toContain("triage");
    expect(mission().labels).toContain("local-only");
    expect(link().providerLabels).toEqual(["bug"]);

    // A stale warning left on the link by an earlier guarded close is refreshed
    // once the close becomes ordinary, then the identical replay skips.
    linkRepo.update(link().id, {
      syncStatus: "warning",
      syncWarning: "External issue closed while Orcy mission has active tasks",
    });
    before = events().length;
    expect(await sync(unlabeled)).toMatchObject({ updatedCount: 1, skippedCount: 0 });
    expect(link()).toMatchObject({ syncStatus: "synced", syncWarning: null });
    expect(events().length).toBe(before);
    expect(await sync(unlabeled)).toMatchObject({ updatedCount: 0, skippedCount: 1 });
  });
  it("counts a guarded closure that persists a changed link as updated, preserves warning details, and counts identical replay as skipped", async () => {
    await syncConnection(githubConnectionId, "manual", makeGitHubAdapter([makeGitHubIssue()]));
    const mission = missionRepo.getMissionsByHabitatId(habitatId).missions[0];
    taskRepo.createTask({ missionId: mission.id, title: "Active task", createdBy: "tester" });

    const closedIssue = makeGitHubIssue({
      status: "closed",
      updatedAt: "2026-01-03T00:00:00Z",
    });

    // First guarded closure: link changes from open/synced to closed/warning
    const firstResult = await syncConnection(
      githubConnectionId,
      "manual",
      makeGitHubAdapter([closedIssue]),
    );

    expect(firstResult).toMatchObject({
      status: "success",
      createdCount: 0,
      updatedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });

    const firstRun = syncRunRepo.getById(firstResult.syncRunId)!;
    expect(firstRun).toMatchObject({
      status: "success",
      createdCount: 0,
      updatedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });

    const linkAfterFirst = linkRepo.listByMissionId(mission.id)[0];
    expect(linkAfterFirst).toMatchObject({
      externalStatus: "closed",
      syncStatus: "warning",
      syncWarning: "External issue closed while Orcy mission has active tasks",
    });

    const missionAfterFirst = missionRepo.getMissionById(mission.id)!;
    expect(missionAfterFirst.status).not.toBe("done");
    expect(missionAfterFirst.labels).toContain("external-closed");

    // Identical warned replay: no persisted change, link stays unchanged, receipt records one skip
    await new Promise((r) => setTimeout(r, 10));
    const replayResult = await syncConnection(
      githubConnectionId,
      "manual",
      makeGitHubAdapter([closedIssue]),
    );

    expect(replayResult).toMatchObject({
      status: "success",
      createdCount: 0,
      updatedCount: 0,
      skippedCount: 1,
      failedCount: 0,
    });

    const replayRun = syncRunRepo.getById(replayResult.syncRunId)!;
    expect(replayRun).toMatchObject({
      status: "success",
      createdCount: 0,
      updatedCount: 0,
      skippedCount: 1,
      failedCount: 0,
    });

    const linkAfterReplay = linkRepo.getById(linkAfterFirst.id)!;
    expect(linkAfterReplay).toEqual(linkAfterFirst);

    // Audit projection consumer sees matching persisted counters for both runs
    const audit = integrationSyncCollector.collect({
      habitatId,
      selectedEntityTypes: new Set(["integration_sync_run"]),
    });
    const firstAudit = audit.events.find((e) => e.entity.id === firstResult.syncRunId)!;
    const replayAudit = audit.events.find((e) => e.entity.id === replayResult.syncRunId)!;
    expect(firstAudit.metadata).toMatchObject({
      createdCount: 0,
      updatedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });
    expect(replayAudit.metadata).toMatchObject({
      createdCount: 0,
      updatedCount: 0,
      skippedCount: 1,
      failedCount: 0,
    });
  });

  it("counts a canceled Linear guarded closure as updated with warning, and counts identical replay as skipped", async () => {
    const mission = missionRepo.createMission({
      habitatId,
      columnId,
      title: "Linear 201",
      description: "Linear body",
      labels: ["external:linear"],
      createdBy: "tester",
    });
    const link = linkRepo.create({
      connectionId: linearConnectionId,
      habitatId,
      missionId: mission.id,
      provider: "linear",
      externalId: "201",
      externalKey: "ORC-201",
      externalUrl: "https://linear.app/test/201",
      externalStatus: "open",
      externalUpdatedAt: "2026-01-03T00:00:00Z",
    });

    const canceledNode = makeLinearNode("201", { name: "Won't fix", type: "canceled" });
    stubLinearFetch([canceledNode]);

    const firstResult = await syncConnection(linearConnectionId, "manual", linearAdapter);
    expect(firstResult).toMatchObject({
      status: "success",
      createdCount: 0,
      updatedCount: 1,
      skippedCount: 0,
      failedCount: 0,
    });
    expect(syncRunRepo.getById(firstResult.syncRunId)).toMatchObject({
      updatedCount: 1,
      skippedCount: 0,
    });

    const linkAfterFirst = linkRepo.getById(link.id)!;
    expect(linkAfterFirst).toMatchObject({
      externalStatus: "closed",
      externalUpdatedAt: canceledNode.updatedAt,
      syncStatus: "warning",
      syncWarning: "Linear issue canceled; Orcy mission status was preserved",
    });
    expect(missionRepo.getMissionById(mission.id)!.status).toBe(mission.status);
    expect(missionRepo.getMissionById(mission.id)!.labels).not.toContain("external-closed");

    // Identical replay
    await new Promise((r) => setTimeout(r, 10));
    stubLinearFetch([canceledNode]);
    const replayResult = await syncConnection(linearConnectionId, "manual", linearAdapter);

    expect(replayResult).toMatchObject({
      status: "success",
      createdCount: 0,
      updatedCount: 0,
      skippedCount: 1,
      failedCount: 0,
    });
    expect(syncRunRepo.getById(replayResult.syncRunId)).toMatchObject({
      updatedCount: 0,
      skippedCount: 1,
    });
    expect(linkRepo.getById(link.id)).toEqual(linkAfterFirst);
  });

  it("covers genuine skip, ordinary success (create/update/close), and failure as independent controls", async () => {
    // Prepare an existing linked open mission to update, another to close, and one owned elsewhere to fail
    const openConn = connectionRepo.getById(githubConnectionId)!;
    syncExternalIssue(
      openConn,
      makeGitHubIssue({ externalId: "gh-upd", externalKey: "acme/repo#upd", title: "Before" }),
    );
    syncExternalIssue(
      openConn,
      makeGitHubIssue({ externalId: "gh-cls", externalKey: "acme/repo#cls", title: "To close" }),
    );

    const otherConn = connectionRepo.create({
      habitatId,
      provider: "github",
      name: "Other",
      authMethod: "pat",
      accessToken: "ghp_other",
      repositoryOwner: "acme",
      repositoryName: "other",
      autoImport: true,
      createdBy: "tester",
    });
    const otherMission = missionRepo.createMission({
      habitatId,
      columnId,
      title: "Owned elsewhere",
      createdBy: "tester",
    });
    linkRepo.create({
      connectionId: otherConn.id,
      habitatId,
      missionId: otherMission.id,
      provider: "github",
      externalId: "gh-fail",
      externalKey: "acme/other#fail",
      externalUrl: "https://github.com/acme/other/issues/fail",
      externalStatus: "open",
    });

    const result = await syncConnection(
      githubConnectionId,
      "manual",
      makeGitHubAdapter([
        // genuine skip: closed unlinked
        makeGitHubIssue({ externalId: "gh-skip", externalKey: "acme/repo#skip", status: "closed" }),
        // ordinary create
        makeGitHubIssue({ externalId: "gh-new", externalKey: "acme/repo#new", status: "open" }),
        // ordinary update
        makeGitHubIssue({ externalId: "gh-upd", externalKey: "acme/repo#upd", title: "After" }),
        // ordinary close (no active tasks)
        makeGitHubIssue({
          externalId: "gh-cls",
          externalKey: "acme/repo#cls",
          title: "To close",
          status: "closed",
        }),
        // failure (conflict on externalId owned by another connection)
        makeGitHubIssue({ externalId: "gh-fail", externalKey: "acme/repo#fail", status: "open" }),
      ]),
    );

    expect(result).toMatchObject({
      status: "partial",
      createdCount: 1,
      updatedCount: 2,
      skippedCount: 1,
      failedCount: 1,
    });
    expect(syncRunRepo.getById(result.syncRunId)).toMatchObject({
      status: "partial",
      createdCount: 1,
      updatedCount: 2,
      skippedCount: 1,
      failedCount: 1,
    });
  });

  it("counts a warned closure with changed issue metadata as updated and marks partial when paired with a failure", async () => {
    await syncConnection(githubConnectionId, "manual", makeGitHubAdapter([makeGitHubIssue()]));
    const mission = missionRepo.getMissionsByHabitatId(habitatId).missions[0];
    taskRepo.createTask({ missionId: mission.id, title: "Active task", createdBy: "tester" });

    // Initial guarded closure
    await syncConnection(
      githubConnectionId,
      "manual",
      makeGitHubAdapter([makeGitHubIssue({ status: "closed", updatedAt: "2026-01-03T00:00:00Z" })]),
    );

    // Owned elsewhere to trigger failure in the second run
    const otherConn = connectionRepo.create({
      habitatId,
      provider: "github",
      name: "Other",
      authMethod: "pat",
      accessToken: "ghp_other",
      repositoryOwner: "acme",
      repositoryName: "other",
      autoImport: true,
      createdBy: "tester",
    });
    const otherMission = missionRepo.createMission({
      habitatId,
      columnId,
      title: "Owned elsewhere",
      createdBy: "tester",
    });
    linkRepo.create({
      connectionId: otherConn.id,
      habitatId,
      missionId: otherMission.id,
      provider: "github",
      externalId: "gh-fail-2",
      externalKey: "acme/other#fail-2",
      externalUrl: "https://github.com/acme/other/issues/fail-2",
      externalStatus: "open",
    });

    // Changed title while still guarded-closed + failing issue
    const result = await syncConnection(
      githubConnectionId,
      "manual",
      makeGitHubAdapter([
        makeGitHubIssue({
          status: "closed",
          title: "Guarded issue (renamed)",
          updatedAt: "2026-01-04T00:00:00Z",
        }),
        makeGitHubIssue({ externalId: "gh-fail-2", externalKey: "acme/repo#fail-2", status: "open" }),
      ]),
    );

    expect(result).toMatchObject({
      status: "partial",
      createdCount: 0,
      updatedCount: 1,
      skippedCount: 0,
      failedCount: 1,
    });
    expect(linkRepo.listByMissionId(mission.id)[0]).toMatchObject({
      externalStatus: "closed",
      syncStatus: "warning",
      syncWarning: "External issue closed while Orcy mission has active tasks",
    });
    expect(missionRepo.getMissionById(mission.id)!.title).toBe("Guarded issue (renamed)");
  });

  it("returns warning on changed guarded closure and skipped on identical replay via syncExternalIssue", async () => {
    const conn = connectionRepo.getById(githubConnectionId)!;
    const created = syncExternalIssue(conn, makeGitHubIssue());
    taskRepo.createTask({ missionId: created.missionId, title: "Active task", createdBy: "tester" });

    const closedIssue = makeGitHubIssue({
      status: "closed",
      updatedAt: "2026-01-03T00:00:00Z",
    });

    const first = syncExternalIssue(conn, closedIssue);
    expect(first.action).toBe("warning");
    const linkAfterFirst = linkRepo.getById(first.linkId)!;
    expect(linkAfterFirst).toMatchObject({
      externalStatus: "closed",
      syncStatus: "warning",
      syncWarning: "External issue closed while Orcy mission has active tasks",
    });

    await new Promise((r) => setTimeout(r, 10));
    const replay = syncExternalIssue(conn, closedIssue);
    expect(replay.action).toBe("skipped");
    expect(linkRepo.getById(first.linkId)).toEqual(linkAfterFirst);
  });

  it("removes the integration-added external-closed on ordinary close and skips replay", () => {
    const s = setupGuarded();
    expect(s.first.action).toBe("warning");
    expect(missionRepo.getMissionById(s.created.missionId)!.labels).toContain("external-closed");
    // A title-changing sync while still guarded writes a generic labels event
    // newer than the add; it must not outrank the add for ownership.
    const renamed = { ...s.closedIssue, title: "Guarded issue (renamed)", updatedAt: "2026-01-04T00:00:00Z" };
    expect(syncExternalIssue(s.conn, renamed).action).toBe("warning");
    getDb().update(tasks).set({ status: "done" }).where(eq(tasks.id, s.task.id)).run();
    const resolving = { ...renamed, updatedAt: "2026-01-05T00:00:00Z" };
    const before = eventsFor(s.created.missionId).length;
    expect(syncExternalIssue(s.conn, resolving).action).toBe("closed");
    const mission = missionRepo.getMissionById(s.created.missionId)!;
    expect(mission.status).toBe("done");
    expect(mission.labels).not.toContain("external-closed");
    expect(linkRepo.getById(s.first.linkId)).toMatchObject({ syncStatus: "synced", syncWarning: null });
    expect(removalEvents(s.created.missionId, s.first.linkId)).toHaveLength(1);
    expect(eventsFor(s.created.missionId).length).toBe(before + 2);
    expect(syncExternalIssue(s.conn, resolving).action).toBe("skipped");
    expect(eventsFor(s.created.missionId).length).toBe(before + 2);
  });

  it("removes the label when the Mission is already done and the link already synced", () => {
    const s = setupGuarded();
    getDb().update(tasks).set({ status: "done" }).where(eq(tasks.id, s.task.id)).run();
    missionRepo.updateMission(s.created.missionId, { status: "done" });
    linkRepo.update(s.first.linkId, { syncStatus: "synced", syncWarning: null });
    expect(syncExternalIssue(s.conn, s.closedIssue).action).toBe("updated");
    expect(missionRepo.getMissionById(s.created.missionId)!.labels).not.toContain("external-closed");
    expect(removalEvents(s.created.missionId, s.first.linkId)).toHaveLength(1);
    const before = eventsFor(s.created.missionId).length;
    expect(syncExternalIssue(s.conn, s.closedIssue).action).toBe("skipped");
    expect(eventsFor(s.created.missionId).length).toBe(before);
  });

  it("removes the label on reopen, preserving status and other labels", () => {
    const s = setupGuarded();
    const statusBefore = missionRepo.getMissionById(s.created.missionId)!.status;
    const reopened = makeGitHubIssue({ status: "open", updatedAt: "2026-01-04T00:00:00Z" });
    expect(syncExternalIssue(s.conn, reopened).action).toBe("updated");
    const mission = missionRepo.getMissionById(s.created.missionId)!;
    expect(mission.status).toBe(statusBefore);
    expect(mission.labels).not.toContain("external-closed");
    expect(mission.labels).toEqual(expect.arrayContaining(["bug", "external:github"]));
    expect(linkRepo.getById(s.first.linkId)).toMatchObject({ syncStatus: "synced", syncWarning: null });
    expect(removalEvents(s.created.missionId, s.first.linkId)).toHaveLength(1);
    // Open-path replay is unchanged: updated with the generic event, no second removal.
    expect(syncExternalIssue(s.conn, reopened).action).toBe("updated");
    expect(removalEvents(s.created.missionId, s.first.linkId)).toHaveLength(1);
    expect(missionRepo.getMissionById(s.created.missionId)!.labels).not.toContain("external-closed");
    // Older guarded closed snapshot is stale: skipped, Mission and link untouched.
    const missionBefore = missionRepo.getMissionById(s.created.missionId);
    const linkBefore = linkRepo.getById(s.first.linkId);
    const before = eventsFor(s.created.missionId).length;
    expect(syncExternalIssue(s.conn, s.closedIssue).action).toBe("skipped");
    expect(eventsFor(s.created.missionId).length).toBe(before);
    expect(missionRepo.getMissionById(s.created.missionId)).toEqual(missionBefore);
    expect(linkRepo.getById(s.first.linkId)).toEqual(linkBefore);
  });

  it("preserves hand-placed and provider external-closed labels", () => {
    const a = setupGuarded({}, true);
    getDb().update(tasks).set({ status: "done" }).where(eq(tasks.id, a.task.id)).run();
    expect(syncExternalIssue(a.conn, a.closedIssue).action).toBe("closed");
    expect(missionRepo.getMissionById(a.created.missionId)!.labels).toContain("external-closed");
    expect(removalEvents(a.created.missionId, a.first.linkId)).toHaveLength(0);

    const b = setupGuarded({ externalId: "gh-102", externalKey: "acme/repo#102" }, true);
    const reopenB = makeGitHubIssue({ externalId: "gh-102", externalKey: "acme/repo#102", status: "open", updatedAt: "2026-01-04T00:00:00Z" });
    expect(syncExternalIssue(b.conn, reopenB).action).toBe("updated");
    expect(missionRepo.getMissionById(b.created.missionId)!.labels).toContain("external-closed");
    expect(removalEvents(b.created.missionId, b.first.linkId)).toHaveLength(0);

    const c = setupGuarded({ externalId: "gh-103", externalKey: "acme/repo#103", labels: ["bug", "external-closed"] });
    const reopenC = makeGitHubIssue({ externalId: "gh-103", externalKey: "acme/repo#103", labels: ["bug", "external-closed"], status: "open", updatedAt: "2026-01-04T00:00:00Z" });
    expect(syncExternalIssue(c.conn, reopenC).action).toBe("updated");
    expect(missionRepo.getMissionById(c.created.missionId)!.labels).toContain("external-closed");
    expect(removalEvents(c.created.missionId, c.first.linkId)).toHaveLength(0);

    // Integration-added marker, but the provider now sends the same label: it
    // stays and no removal event is written.
    const d = setupGuarded({ externalId: "gh-104", externalKey: "acme/repo#104" });
    const reopenD = makeGitHubIssue({ externalId: "gh-104", externalKey: "acme/repo#104", labels: ["bug", "external-closed"], status: "open", updatedAt: "2026-01-04T00:00:00Z" });
    expect(syncExternalIssue(d.conn, reopenD).action).toBe("updated");
    expect(missionRepo.getMissionById(d.created.missionId)!.labels).toContain("external-closed");
    expect(removalEvents(d.created.missionId, d.first.linkId)).toHaveLength(0);

    // After an integration removal, a hand-placed label is manual again: the
    // stale add event must not let a later sync delete it.
    const e = setupGuarded({ externalId: "gh-105", externalKey: "acme/repo#105" });
    getDb().update(tasks).set({ status: "done" }).where(eq(tasks.id, e.task.id)).run();
    expect(syncExternalIssue(e.conn, e.closedIssue).action).toBe("closed");
    const m = missionRepo.getMissionById(e.created.missionId)!;
    missionRepo.updateMission(e.created.missionId, { labels: [...m.labels, "external-closed"] });
    expect(syncExternalIssue(e.conn, e.closedIssue).action).toBe("skipped");
    expect(missionRepo.getMissionById(e.created.missionId)!.labels).toContain("external-closed");
    expect(removalEvents(e.created.missionId, e.first.linkId)).toHaveLength(1);
  });

  it("keeps the warning and retries when the label removal loses the version race", () => {
    const conn = connectionRepo.getById(linearConnectionId)!;
    const mission = missionRepo.createMission({ habitatId, columnId, title: "Linear 301", description: "Linear body", labels: ["external:linear"], createdBy: "tester" });
    const link = linkRepo.create({ connectionId: linearConnectionId, habitatId, missionId: mission.id, provider: "linear", externalId: "301", externalKey: "ORC-301", externalUrl: "https://linear.app/test/301", externalStatus: "open", externalUpdatedAt: "2026-01-02T00:00:00Z" });
    const task = taskRepo.createTask({ missionId: mission.id, title: "Active task", createdBy: "tester" });
    const closedIssue: ExternalIssue = { provider: "linear", externalId: "301", externalKey: "ORC-301", title: "Linear 301", body: "Linear body", status: "closed", labels: [], url: "https://linear.app/test/301", updatedAt: "2026-01-03T00:00:00Z", rawProviderPayload: { state: { name: "Done", type: "completed" } } };
    expect(syncExternalIssue(conn, closedIssue).action).toBe("warning");
    expect(missionRepo.getMissionById(mission.id)!.labels).toContain("external-closed");
    getDb().update(tasks).set({ status: "done" }).where(eq(tasks.id, task.id)).run();
    missionMockState.failVersionedOnce = true;
    expect(syncExternalIssue(conn, closedIssue).action).toBe("warning");
    expect(missionRepo.getMissionById(mission.id)!.labels).toContain("external-closed");
    expect(removalEvents(mission.id, link.id)).toHaveLength(0);
    expect(linkRepo.getById(link.id)).toMatchObject({ syncStatus: "warning", syncWarning: "Failed to remove external-closed label from Orcy mission; the next sync retries" });
    expect(syncExternalIssue(conn, closedIssue).action).toBe("updated");
    expect(missionRepo.getMissionById(mission.id)!.labels).not.toContain("external-closed");
    expect(removalEvents(mission.id, link.id)).toHaveLength(1);
    expect(linkRepo.getById(link.id)).toMatchObject({ syncStatus: "synced", syncWarning: null });
  });

  it("keeps external-closed and the warning for a done Mission with an active Task", () => {
    const s = setupGuarded({}, false, true);
    expect(s.first.action).toBe("warning");
    expect(missionRepo.getMissionById(s.created.missionId)!.labels).toContain("external-closed");
    expect(removalEvents(s.created.missionId, s.first.linkId)).toHaveLength(0);
    expect(linkRepo.getById(s.first.linkId)).toMatchObject({ syncStatus: "warning" });
  });
});
