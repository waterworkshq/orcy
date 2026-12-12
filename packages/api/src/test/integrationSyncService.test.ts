import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { getDb, closeDb, initTestDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as connectionRepo from "../repositories/integrationConnection.js";
import * as linkRepo from "../repositories/externalIssueLink.js";
import * as missionRepo from "../repositories/mission.js";
import * as missionEventRepo from "../repositories/events/event-feature.js";
import * as taskRepo from "../repositories/task.js";
import * as candidateRepo from "../repositories/externalIntakeCandidate.js";
import * as syncRunRepo from "../repositories/integrationSyncRun.js";
import { promoteIntakeCandidate, syncConnection, syncExternalIssue } from "../services/integrations/syncService.js";
import type { IssueProviderAdapter } from "../services/integrations/types.js";
import type { ExternalIssue } from "@orcy/shared";
import { tasks, columns as columnsTable, habitats } from "../db/schema/index.js";

let habitatId: string;
let columnId: string;
let connectionId: string;

function makeFakeAdapter(issues: ExternalIssue[]): IssueProviderAdapter {
  return {
    provider: "github",
    listIssues: async () => issues,
    getIssue: async (_conn, externalId) => issues.find((i) => i.externalId === externalId) ?? null,
  };
}

function makeIssue(overrides: Partial<ExternalIssue> = {}): ExternalIssue {
  return {
    provider: "github",
    externalId: "12345",
    externalKey: "acme/repo#42",
    title: "Test Issue",
    body: "Issue body",
    status: "open",
    labels: ["bug"],
    url: "https://github.com/acme/repo/issues/42",
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeJiraIssue(overrides: Partial<ExternalIssue> = {}): ExternalIssue {
  return {
    provider: "jira",
    externalId: "JIRA-101",
    externalKey: "PROJ-101",
    title: "Jira Bug",
    body: "Something broke",
    status: "open",
    labels: ["bug"],
    url: "https://mysite.atlassian.net/browse/PROJ-101",
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

beforeEach(async () => {
  await initTestDb();
  const db = getDb();
  db.delete(tasks).run();
  db.delete(columnsTable).run();
  db.delete(habitats).run();

  const habitat = habitatRepo.createHabitat({ name: "Test Habitat" });
  habitatId = habitat.id;

  const col = columnRepo.createColumn({ habitatId, name: "Todo", order: 0, requiresClaim: false });
  columnId = col.id;

  const conn = connectionRepo.create({
    habitatId,
    provider: "github",
    name: "Test GitHub",
    authMethod: "pat",
    accessToken: "ghp_test",
    repositoryOwner: "acme",
    repositoryName: "repo",
    autoImport: true,
    createdBy: "user1",
  });
  connectionId = conn.id;
});

afterEach(() => {
  closeDb();
});

describe("syncService", () => {
  it("creates a mission in Todo for open issue", async () => {
    const adapter = makeFakeAdapter([makeIssue()]);
    const result = await syncConnection(connectionId, "manual", adapter);

    expect(result.status).toBe("success");
    expect(result.createdCount).toBe(1);

    const { missions } = missionRepo.getMissionsByHabitatId(habitatId);
    expect(missions).toHaveLength(1);
    expect(missions[0].title).toBe("Test Issue");
    expect(missions[0].labels).toContain("external:github");
    expect(missions[0].labels).toContain("bug");
  });

  it("second sync updates same mission without duplicating", async () => {
    const adapter1 = makeFakeAdapter([makeIssue()]);
    await syncConnection(connectionId, "manual", adapter1);

    const adapter2 = makeFakeAdapter([makeIssue({ title: "Updated Title" })]);
    const result = await syncConnection(connectionId, "manual", adapter2);

    expect(result.createdCount).toBe(0);
    expect(result.updatedCount).toBe(1);

    const { missions } = missionRepo.getMissionsByHabitatId(habitatId);
    expect(missions).toHaveLength(1);
    expect(missions[0].title).toBe("Updated Title");
  });

  it("emits integration-sourced mission events for create and update side effects", async () => {
    const adapter1 = makeFakeAdapter([makeIssue()]);
    const first = await syncConnection(connectionId, "manual", adapter1);
    const mission = missionRepo.getMissionsByHabitatId(habitatId).missions[0];

    const adapter2 = makeFakeAdapter([makeIssue({ title: "Updated Title" })]);
    const second = await syncConnection(connectionId, "manual", adapter2);

    const events = missionEventRepo.getMissionEventsByMissionId(mission.id, 10).events;

    expect(events).toHaveLength(2);
    expect(events.map((event) => event.action).toSorted()).toEqual(["created", "updated"]);
    for (const event of events) {
      expect(event).toMatchObject({
        actorType: "system",
        actorId: "system:integration-sync",
      });
      expect(event.metadata).toMatchObject({
        provider: "github",
        externalId: "12345",
        audit: {
          source: "integration_sync",
          provider: "github",
          externalId: "12345",
        },
      });
    }
    expect(
      events.map((event) => (event.metadata as any).audit.integrationSyncRunId).toSorted(),
    ).toEqual([first.syncRunId, second.syncRunId].toSorted());
  });

  it("edited issue updates mission title and body", async () => {
    const adapter1 = makeFakeAdapter([makeIssue()]);
    await syncConnection(connectionId, "manual", adapter1);

    const adapter2 = makeFakeAdapter([makeIssue({ title: "New Title", body: "New body" })]);
    await syncConnection(connectionId, "manual", adapter2);

    const { missions } = missionRepo.getMissionsByHabitatId(habitatId);
    expect(missions[0].title).toBe("New Title");
    expect(missions[0].description).toBe("New body");
  });

  it("labels preserve Orcy-only labels", async () => {
    const adapter1 = makeFakeAdapter([makeIssue({ labels: ["bug"] })]);
    await syncConnection(connectionId, "manual", adapter1);

    const mission = missionRepo.getMissionsByHabitatId(habitatId).missions[0];
    missionRepo.updateMission(mission.id, { labels: [...mission.labels, "orcy-custom"] });

    const adapter2 = makeFakeAdapter([makeIssue({ labels: ["enhancement"] })]);
    await syncConnection(connectionId, "manual", adapter2);

    const updated = missionRepo.getMissionById(mission.id)!;
    expect(updated.labels).toContain("orcy-custom");
    expect(updated.labels).toContain("enhancement");
    expect(updated.labels).not.toContain("bug");
  });

  it("no Todo column falls back to first non-terminal column", async () => {
    const db = getDb();
    db.delete(columnsTable).run();

    const inProgress = columnRepo.createColumn({
      habitatId,
      name: "In Progress",
      order: 1,
      requiresClaim: false,
      isTerminal: false,
    });
    columnRepo.createColumn({
      habitatId,
      name: "Done",
      order: 0,
      requiresClaim: false,
      isTerminal: true,
    });

    const adapter = makeFakeAdapter([makeIssue()]);
    const result = await syncConnection(connectionId, "manual", adapter);

    expect(result.createdCount).toBe(1);
    const { missions } = missionRepo.getMissionsByHabitatId(habitatId);
    expect(missions).toHaveLength(1);
    expect(missions[0]).toMatchObject({ title: "Test Issue", columnId: inProgress.id });
  });

  it("closed issue with no tasks marks mission done", async () => {
    const adapter1 = makeFakeAdapter([makeIssue()]);
    await syncConnection(connectionId, "manual", adapter1);

    const mission = missionRepo.getMissionsByHabitatId(habitatId).missions[0];

    const adapter2 = makeFakeAdapter([makeIssue({ status: "closed" })]);
    await syncConnection(connectionId, "manual", adapter2);

    const updated = missionRepo.getMissionById(mission.id)!;
    expect(updated.status).toBe("done");
    const events = missionEventRepo.getMissionEventsByMissionId(mission.id, 10).events;
    expect(events.some((event) => event.action === "status_changed")).toBe(true);
  });

  it("closed issue with active tasks adds external-closed label and warning", async () => {
    const adapter1 = makeFakeAdapter([makeIssue()]);
    await syncConnection(connectionId, "manual", adapter1);

    const mission = missionRepo.getMissionsByHabitatId(habitatId).missions[0];
    taskRepo.createTask({ missionId: mission.id, title: "Active task", createdBy: "test" });

    const adapter2 = makeFakeAdapter([makeIssue({ status: "closed" })]);
    await syncConnection(connectionId, "manual", adapter2);

    const updated = missionRepo.getMissionById(mission.id)!;
    expect(updated.status).not.toBe("done");
    expect(updated.labels).toContain("external-closed");

    const link = linkRepo.listByMissionId(mission.id)[0];
    expect(link.syncStatus).toBe("warning");
    expect(link.syncWarning).toBe("External issue closed while Orcy mission has active tasks");
  });

  it("rejects disabled connection", async () => {
    connectionRepo.disable(connectionId);

    const adapter = makeFakeAdapter([makeIssue()]);
    await expect(syncConnection(connectionId, "manual", adapter)).rejects.toThrow("disabled");
  });

  it("records sync run with counts", async () => {
    const adapter = makeFakeAdapter([
      makeIssue({ externalId: "1", externalKey: "a#1" }),
      makeIssue({ externalId: "2", externalKey: "a#2" }),
    ]);

    const result = await syncConnection(connectionId, "manual", adapter);
    expect(result.createdCount).toBe(2);
    expect(result.status).toBe("success");
  });

  it("syncExternalIssue skips closed unlinked issues", () => {
    const connection = connectionRepo.getById(connectionId)!;
    const result = syncExternalIssue(connection, makeIssue({ status: "closed" }));
    expect(result.action).toBe("skipped");
  });
});

describe("syncService — pulls that stop at the page cap", () => {
  const NOTE =
    "Stopped at Orcy's 100-page sync limit with more issues still at the provider; counts cover only the fetched issues. Syncing again starts from the first page.";

  /** A paged adapter that stopped at its cap: the same result shape the Jira and Linear adapters return. */
  function makeCappedAdapter(issues: ExternalIssue[]): IssueProviderAdapter {
    return {
      provider: "github",
      listIssues: async () => ({ issues, pageCap: 100 }),
      getIssue: async () => null,
    };
  }

  /** Links the issue to a Mission through a second connection, so admitting it here is refused. */
  function ownIssueElsewhere(externalId: string) {
    const other = connectionRepo.create({
      habitatId,
      provider: "github",
      name: "Other Repo",
      authMethod: "pat",
      accessToken: "ghp_other",
      repositoryOwner: "acme",
      repositoryName: "repo2",
      autoImport: true,
      createdBy: "user1",
    });
    const mission = missionRepo.createMission({
      habitatId,
      columnId,
      title: "Owned elsewhere",
      createdBy: "user1",
    });
    linkRepo.create({
      connectionId: other.id,
      habitatId,
      missionId: mission.id,
      provider: "github",
      externalId,
      externalKey: `acme/repo2#${externalId}`,
      externalUrl: `https://github.com/acme/repo2/issues/${externalId}`,
      externalStatus: "open",
    });
  }

  it("reports a capped pull as partial with the reason, even when no fetched issue fails", async () => {
    const result = await syncConnection(connectionId, "manual", makeCappedAdapter([makeIssue()]));

    expect(result).toEqual({
      syncRunId: expect.any(String),
      status: "partial",
      createdCount: 1,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      error: NOTE,
    });
    expect(missionRepo.getMissionsByHabitatId(habitatId).missions).toHaveLength(1);
    expect(syncRunRepo.getById(result.syncRunId)).toMatchObject({
      status: "partial",
      createdCount: 1,
      failedCount: 0,
      error: NOTE,
    });
    // The note belongs to the run; the connection's `lastSyncError` stays errors-only.
    expect(connectionRepo.getById(connectionId)).toMatchObject({
      lastSyncStatus: "partial",
      lastSyncError: null,
    });
  });

  it("counts failed issues on a capped pull and stays partial while it commits something", async () => {
    ownIssueElsewhere("taken");
    const adapter = makeCappedAdapter([
      makeIssue({ externalId: "taken", externalKey: "acme/repo#7" }),
      makeIssue({ externalId: "fresh", externalKey: "acme/repo#8" }),
    ]);

    const result = await syncConnection(connectionId, "manual", adapter);

    expect(result).toMatchObject({
      status: "partial",
      createdCount: 1,
      failedCount: 1,
      error: NOTE,
    });
  });

  it("reports failed, ahead of partial, when a capped pull commits nothing", async () => {
    ownIssueElsewhere("taken");
    const adapter = makeCappedAdapter([makeIssue({ externalId: "taken", externalKey: "acme/repo#7" })]);

    const result = await syncConnection(connectionId, "manual", adapter);

    expect(result).toMatchObject({ status: "failed", createdCount: 0, failedCount: 1, error: NOTE });
    expect(connectionRepo.getById(connectionId)).toMatchObject({
      lastSyncStatus: "failed",
      lastSyncError: null,
    });
  });

  it("reports a rejected pull as failed with the provider's message and nothing counted", async () => {
    const adapter = makeFakeAdapter([]);
    adapter.listIssues = async () => {
      throw new Error("GitHub API error: 403 rate limit exceeded");
    };

    const result = await syncConnection(connectionId, "manual", adapter);

    expect(result).toEqual({
      syncRunId: expect.any(String),
      status: "failed",
      createdCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      failedCount: 0,
      error: "GitHub API error: 403 rate limit exceeded",
    });
    expect(syncRunRepo.getById(result.syncRunId)).toMatchObject({
      status: "failed",
      createdCount: 0,
      error: "GitHub API error: 403 rate limit exceeded",
    });
    expect(connectionRepo.getById(connectionId)).toMatchObject({
      lastSyncStatus: "failed",
      lastSyncError: "GitHub API error: 403 rate limit exceeded",
    });
  });
});

describe("syncService — intake candidate path", () => {
  let jiraConnectionId: string;

  beforeEach(async () => {
    await initTestDb();
    const db = getDb();
    db.delete(tasks).run();
    db.delete(columnsTable).run();
    db.delete(habitats).run();

    const habitat = habitatRepo.createHabitat({ name: "Test Habitat" });
    habitatId = habitat.id;
    columnId = columnRepo.createColumn({
      habitatId,
      name: "Todo",
      order: 0,
      requiresClaim: false,
    }).id;

    const conn = connectionRepo.create({
      habitatId,
      provider: "jira",
      name: "Test Jira",
      authMethod: "api_key",
      accessToken: "jira-test",
      externalTenantId: "cloud-1",
      externalTenantName: "MySite",
      externalBaseUrl: "https://mysite.atlassian.net",
      projectKey: "PROJ",
      pullEnabled: true,
      autoImport: false,
      createdBy: "user1",
    });
    jiraConnectionId = conn.id;
  });

  afterEach(() => {
    closeDb();
  });

  it("creates intake candidate for non-GitHub provider", () => {
    const connection = connectionRepo.getById(jiraConnectionId)!;
    const result = syncExternalIssue(connection, makeJiraIssue());

    expect(result.action).toBe("created");
    expect(result.missionId).toBe("");

    const candidates = candidateRepo.listByHabitat(habitatId);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].sourceTitle).toBe("Jira Bug");
    expect(candidates[0].provider).toBe("jira");
    expect(candidates[0].reviewStatus).toBe("new");
  });

  it("updates existing candidate on second sync", () => {
    const connection = connectionRepo.getById(jiraConnectionId)!;
    syncExternalIssue(connection, makeJiraIssue());
    const result = syncExternalIssue(connection, makeJiraIssue({ title: "Updated Jira Bug" }));

    expect(result.action).toBe("updated");

    const candidates = candidateRepo.listByHabitat(habitatId);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].sourceTitle).toBe("Updated Jira Bug");
  });

  it("skips closed issue that has no existing candidate", () => {
    const connection = connectionRepo.getById(jiraConnectionId)!;
    const result = syncExternalIssue(connection, makeJiraIssue({ status: "closed" }));

    expect(result.action).toBe("skipped");

    const candidates = candidateRepo.listByHabitat(habitatId);
    expect(candidates).toHaveLength(0);
  });

  it("auto-ignores existing candidate when source issue closes", () => {
    const connection = connectionRepo.getById(jiraConnectionId)!;
    syncExternalIssue(connection, makeJiraIssue());

    let candidates = candidateRepo.listByHabitat(habitatId);
    expect(candidates[0].reviewStatus).toBe("new");

    syncExternalIssue(connection, makeJiraIssue({ status: "closed" }));

    candidates = candidateRepo.listByHabitat(habitatId);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].reviewStatus).toBe("ignored");
  });

  it("still applies Jira snapshots in delivery order to candidates and linked Missions", () => {
    const connection = connectionRepo.getById(jiraConnectionId)!;
    const newer = makeJiraIssue({ updatedAt: "2026-01-03T00:00:00Z" });
    const older = makeJiraIssue({ title: "Earlier Jira snapshot", updatedAt: "2026-01-02T00:00:00Z" });
    syncExternalIssue(connection, newer);
    expect(syncExternalIssue(connection, older).action).toBe("updated");

    const candidate = candidateRepo.findByConnectionAndExternalId(connection.id, newer.externalId)!;
    expect(candidate).toMatchObject({ sourceTitle: older.title, externalUpdatedAt: older.updatedAt });
    const { mission, link } = promoteIntakeCandidate({
      candidateId: candidate.id, createdBy: "reviewer", verifyAccess: (id) => expect(id).toBe(habitatId),
    });
    expect(link.externalUpdatedAt).toBeNull();

    syncExternalIssue(connection, newer);
    expect(syncExternalIssue(connection, older).action).toBe("updated");
    expect(missionRepo.getMissionById(mission.id)?.title).toBe(older.title);
    expect(linkRepo.getById(link.id)?.externalUpdatedAt).toBe(older.updatedAt);
  });

  it("does not auto-ignore candidate that is already promoted", () => {
    const connection = connectionRepo.getById(jiraConnectionId)!;
    syncExternalIssue(connection, makeJiraIssue());

    const candidates = candidateRepo.listByHabitat(habitatId);
    const mission = missionRepo.createMission({
      habitatId,
      columnId,
      title: "Promoted",
      description: "",
      priority: "medium",
      labels: [],
      createdBy: "test",
    });
    candidateRepo.update(candidates[0].id, {
      reviewStatus: "promoted",
      promotedMissionId: mission.id,
    });

    syncExternalIssue(connection, makeJiraIssue({ status: "closed" }));

    const updated = candidateRepo.getById(candidates[0].id)!;
    expect(updated.reviewStatus).toBe("promoted");
  });

  it("GitHub connection without autoImport creates intake candidate", () => {
    const conn = connectionRepo.create({
      habitatId,
      provider: "github",
      name: "GitHub No Auto",
      authMethod: "pat",
      accessToken: "ghp_test2",
      repositoryOwner: "acme",
      repositoryName: "repo2",
      autoImport: false,
      pullEnabled: true,
      createdBy: "user1",
    });

    const connection = connectionRepo.getById(conn.id)!;
    const result = syncExternalIssue(connection, {
      provider: "github",
      externalId: "gh-999",
      externalKey: "acme/repo2#999",
      title: "GH Issue",
      body: "body",
      status: "open",
      labels: [],
      url: "https://github.com/acme/repo2/issues/999",
      updatedAt: new Date().toISOString(),
    });

    expect(result.action).toBe("created");
    expect(result.missionId).toBe("");

    const candidates = candidateRepo.listByHabitat(habitatId);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].provider).toBe("github");
  });
});
