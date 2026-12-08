import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { getDb, closeDb, initTestDb } from "../db/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as connectionRepo from "../repositories/integrationConnection.js";
import * as missionRepo from "../repositories/mission.js";
import * as candidateRepo from "../repositories/externalIntakeCandidate.js";
import * as linkRepo from "../repositories/externalIssueLink.js";
import * as syncRunRepo from "../repositories/integrationSyncRun.js";
import * as taskRepo from "../repositories/task.js";
import { githubAdapter } from "../services/integrations/githubAdapter.js";
import { promoteIntakeCandidate, syncConnection } from "../services/integrations/syncService.js";
import {
  dispatchGitHubIssueWebhook,
  resolveGitHubIssueIngress,
} from "../services/integrations/webhookService.js";
import type { GitHubWebhookPayload } from "../services/integrations/webhookService.js";
import { tasks, columns as columnsTable, habitats, missionEvents } from "../db/schema/index.js";
import crypto from "crypto";

let habitatId: string;
let columnId: string;

function makePayload(overrides: Partial<GitHubWebhookPayload> = {}): GitHubWebhookPayload {
  return {
    action: "opened",
    issue: {
      id: 12345,
      node_id: "NODE_12345",
      number: 42,
      title: "Webhook Issue",
      body: "Issue body",
      state: "open",
      html_url: "https://github.com/acme/repo/issues/42",
      labels: [{ name: "bug" }],
      user: { login: "testuser" },
      updated_at: new Date().toISOString(),
    },
    repository: {
      full_name: "acme/repo",
      owner: { login: "acme" },
      name: "repo",
    },
    ...overrides,
  };
}

function signPayload(body: string, secret: string): string {
  return "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
}

// Composition helper mirroring the historical combined handler: resolve
// credential authority from the signature, then dispatch. Production composes
// these at the route (verified-ingress guard → dispatch); this file-local
// seam keeps the service-level cases readable.
function handleGitHubIssueWebhook(
  rawBody: string,
  signature: string | undefined,
  payload: GitHubWebhookPayload,
): { statusCode: number; body: string } {
  return dispatchGitHubIssueWebhook(payload, resolveGitHubIssueIngress(rawBody, signature, payload));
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
});

afterEach(() => {
  closeDb();
});

describe("handleGitHubIssueWebhook", () => {
  it("rejects invalid signature", () => {
    connectionRepo.create({
      habitatId,
      provider: "github",
      name: "Test",
      authMethod: "pat",
      repositoryOwner: "acme",
      repositoryName: "repo",
      webhookSecret: "secret123",
      createdBy: "user1",
    });

    const payload = makePayload();
    const rawBody = JSON.stringify(payload);
    handleGitHubIssueWebhook(rawBody, "sha256=invalid_signature", payload);

    const missions = missionRepo.getMissionsByHabitatId(habitatId);
    expect(missions.missions).toHaveLength(0);
  });

  it("rejects missing signature when webhook secret is configured", () => {
    connectionRepo.create({
      habitatId,
      provider: "github",
      name: "Test",
      authMethod: "pat",
      repositoryOwner: "acme",
      repositoryName: "repo",
      webhookSecret: "secret123",
      autoImport: true,
      createdBy: "user1",
    });

    const payload = makePayload();
    const rawBody = JSON.stringify(payload);
    // No signature header — attacker omits x-hub-signature-256 entirely
    const result = handleGitHubIssueWebhook(rawBody, undefined, payload);

    expect(result.statusCode).toBe(200);
    expect(result.body).toBe("OK");
    // No mission should be created — the payload must be rejected
    const missions = missionRepo.getMissionsByHabitatId(habitatId);
    expect(missions.missions).toHaveLength(0);
  });

  it("opens and imports when connection exists", () => {
    connectionRepo.create({
      habitatId,
      provider: "github",
      name: "Test",
      authMethod: "pat",
      repositoryOwner: "acme",
      repositoryName: "repo",
      webhookSecret: "secret123",
      autoImport: true,
      createdBy: "user1",
    });

    const payload = makePayload();
    const rawBody = JSON.stringify(payload);
    const signature = signPayload(rawBody, "secret123");
    const result = handleGitHubIssueWebhook(rawBody, signature, payload);

    expect(result.statusCode).toBe(200);
    const missions = missionRepo.getMissionsByHabitatId(habitatId);
    expect(missions.missions).toHaveLength(1);
    expect(missions.missions[0].title).toBe("Webhook Issue");
  });

  it("edited event updates linked mission", () => {
    connectionRepo.create({
      habitatId,
      provider: "github",
      name: "Test",
      authMethod: "pat",
      repositoryOwner: "acme",
      repositoryName: "repo",
      webhookSecret: "secret123",
      autoImport: true,
      createdBy: "user1",
    });

    const payload1 = makePayload();
    const rawBody1 = JSON.stringify(payload1);
    handleGitHubIssueWebhook(rawBody1, signPayload(rawBody1, "secret123"), payload1);

    const payload2 = makePayload({
      action: "edited",
      issue: { ...makePayload().issue!, title: "Edited Title" },
    });
    const rawBody2 = JSON.stringify(payload2);
    handleGitHubIssueWebhook(rawBody2, signPayload(rawBody2, "secret123"), payload2);

    const missions = missionRepo.getMissionsByHabitatId(habitatId);
    expect(missions.missions).toHaveLength(1);
    expect(missions.missions[0].title).toBe("Edited Title");
  });

  it("closed event follows guarded close rule", () => {
    connectionRepo.create({
      habitatId,
      provider: "github",
      name: "Test",
      authMethod: "pat",
      repositoryOwner: "acme",
      repositoryName: "repo",
      webhookSecret: "secret123",
      autoImport: true,
      createdBy: "user1",
    });

    const payload1 = makePayload();
    const rawBody1 = JSON.stringify(payload1);
    handleGitHubIssueWebhook(rawBody1, signPayload(rawBody1, "secret123"), payload1);

    const missions = missionRepo.getMissionsByHabitatId(habitatId);
    const missionId = missions.missions[0].id;

    const payload2 = makePayload({
      action: "closed",
      issue: { ...makePayload().issue!, state: "closed" },
    });
    const rawBody2 = JSON.stringify(payload2);
    handleGitHubIssueWebhook(rawBody2, signPayload(rawBody2, "secret123"), payload2);

    const updated = missionRepo.getMissionById(missionId)!;
    expect(updated.status).toBe("done");
  });

  it("ignores unsupported events", () => {
    const payload = makePayload({ action: "assigned" });
    const result = handleGitHubIssueWebhook("{}", undefined, payload);
    expect(result.statusCode).toBe(200);
    expect(result.body).toContain("not handled");
  });

  it("ignores pull requests", () => {
    connectionRepo.create({
      habitatId,
      provider: "github",
      name: "Test",
      authMethod: "pat",
      repositoryOwner: "acme",
      repositoryName: "repo",
      webhookSecret: "secret123",
      createdBy: "user1",
    });

    const payload = makePayload({
      issue: {
        ...makePayload().issue!,
        pull_request: { url: "https://api.github.com/repos/acme/repo/pulls/42" },
      },
    });
    const rawBody = JSON.stringify(payload);
    const result = handleGitHubIssueWebhook(rawBody, signPayload(rawBody, "secret123"), payload);

    expect(result.statusCode).toBe(200);
    expect(result.body).toBe("Pull request ignored");
  });
});

describe("GitHub issue snapshot ordering", () => {
  const externalId = "NODE_12345";
  const newerTime = "2026-01-03T00:00:00Z";
  const olderTime = "2026-01-02T00:00:00Z";
  const secret = "ordering-test-secret";

  function connect(autoImport: boolean) {
    return connectionRepo.create({
      habitatId,
      provider: "github",
      name: "Issue ordering",
      authMethod: "pat",
      accessToken: "fixture-token",
      repositoryOwner: "acme",
      repositoryName: "repo",
      webhookSecret: secret,
      autoImport,
      createdBy: "user1",
    });
  }

  function deliver(action: string, issue: Partial<NonNullable<GitHubWebhookPayload["issue"]>>) {
    const payload = makePayload({ action });
    const rawBody = JSON.stringify({ ...payload, issue: { ...payload.issue, ...issue } });
    expect(handleGitHubIssueWebhook(rawBody, signPayload(rawBody, secret), JSON.parse(rawBody)))
      .toEqual({ statusCode: 200, body: "OK" });
  }

  function readLinkedState(connectionId: string) {
    const link = linkRepo.findByConnectionAndExternalId(connectionId, externalId)!;
    return {
      link,
      mission: missionRepo.getMissionById(link.missionId),
      audit: getDb().select().from(missionEvents).where(eq(missionEvents.missionId, link.missionId)).all(),
    };
  }

  function deliverReopen() {
    deliver("reopened", {
      updated_at: newerTime,
      title: "Reopened issue",
      body: "Newer context",
      labels: [{ name: "current" }],
    });
  }

  function deliverOlderClose() {
    deliver("closed", {
      updated_at: olderTime,
      state: "closed",
      title: "Old title",
      body: "Old context",
      labels: [{ name: "outdated" }],
    });
  }

  it("keeps the reopened Mission, provider labels, link, and audit rows after a delayed close", () => {
    const connection = connect(true);
    deliver("opened", { updated_at: "2026-01-01T00:00:00Z" });
    const { link } = readLinkedState(connection.id);
    missionRepo.updateMission(link.missionId, { labels: ["bug", "external:github", "local"] });
    deliverReopen();

    const reopened = readLinkedState(connection.id);
    expect(reopened.link).toMatchObject({
      externalStatus: "open", externalUpdatedAt: newerTime, providerLabels: ["current"],
    });
    expect(reopened.mission).toMatchObject({
      status: "not_started", title: "Reopened issue", description: "Newer context",
      labels: ["external:github", "local", "current"],
    });
    expect(reopened.audit.map((event) => event.action).toSorted()).toEqual(["created", "updated"]);

    deliverOlderClose();

    expect(readLinkedState(connection.id)).toEqual(reopened);
  });

  it("keeps the latest intake fields and review status after a delayed close", () => {
    const connection = connect(false);
    const readCandidate = () => candidateRepo.findByConnectionAndExternalId(connection.id, externalId);
    deliver("opened", { updated_at: "2026-01-01T00:00:00Z" });
    deliverReopen();

    const reopened = readCandidate();
    expect(reopened).toMatchObject({
      reviewStatus: "new", sourceStatus: "open", sourceTitle: "Reopened issue",
      sourceBody: "Newer context", sourceLabels: ["current"], externalUpdatedAt: newerTime,
    });

    deliverOlderClose();

    expect(readCandidate()).toEqual(reopened);
    expect(linkRepo.findByConnectionAndExternalId(connection.id, externalId)).toBeNull();
    expect(getDb().select().from(missionEvents).all()).toEqual([]);
  });

  it.each([true, false])("applies equal-time and later edits and retains the watermark across undated edits (autoImport=%s)", (autoImport) => {
    const connection = connect(autoImport);
    const readSnapshot = () => {
      if (autoImport) {
        const { link, mission } = readLinkedState(connection.id);
        return { title: mission?.title, watermark: link.externalUpdatedAt };
      }
      const candidate = candidateRepo.findByConnectionAndExternalId(connection.id, externalId)!;
      return { title: candidate.sourceTitle, watermark: candidate.externalUpdatedAt };
    };

    deliverReopen();
    const sameInstant = "2026-01-02T19:00:00-05:00";
    deliver("edited", { updated_at: sameInstant, title: "Equal instant" });
    expect(readSnapshot()).toEqual({ title: "Equal instant", watermark: sameInstant });

    const laterTime = "2026-01-04T00:00:00.0002Z";
    deliver("edited", { updated_at: laterTime, title: "Later edit" });
    expect(readSnapshot()).toEqual({ title: "Later edit", watermark: laterTime });

    deliver("edited", { updated_at: undefined, title: "No provider time" });
    expect(readSnapshot()).toEqual({ title: "No provider time", watermark: laterTime });

    // Date.parse rolls this impossible calendar date into March.
    deliver("edited", { updated_at: "2026-02-30T00:00:00Z", title: "Unusable provider time" });
    expect(readSnapshot()).toEqual({ title: "Unusable provider time", watermark: laterTime });

    deliver("edited", { updated_at: "2026-01-03T12:00:00Z", title: "Between the two watermarks" });
    expect(readSnapshot()).toEqual({ title: "Unusable provider time", watermark: laterTime });

    deliver("edited", { updated_at: "2026-01-04T00:00:00.0001Z", title: "Earlier in the same millisecond" });
    expect(readSnapshot()).toEqual({ title: "Unusable provider time", watermark: laterTime });
  });

  it("checks the promoted Mission against the candidate's last known provider time", () => {
    const connection = connect(false);
    deliverReopen();
    deliver("edited", { updated_at: undefined, title: "Reviewed context" });
    const candidate = candidateRepo.findByConnectionAndExternalId(connection.id, externalId)!;

    const promoted = promoteIntakeCandidate({
      candidateId: candidate.id,
      createdBy: "reviewer",
      verifyAccess: (id) => expect(id).toBe(habitatId),
    });

    const before = readLinkedState(connection.id);
    expect(before.link).toMatchObject({ externalStatus: "open", externalUpdatedAt: newerTime });
    expect(before.mission).toMatchObject({ title: "Reviewed context", createdBy: "reviewer" });
    expect(candidateRepo.getById(candidate.id)).toMatchObject({
      reviewStatus: "promoted", promotedMissionId: promoted.mission.id,
    });

    deliverOlderClose();

    expect(readLinkedState(connection.id)).toEqual(before);
    expect(candidateRepo.getById(candidate.id)).toEqual(promoted.candidate);
  });

  it("skips stale opens and closed issues after the auto-import toggle", () => {
    const connection = connect(false);
    deliverReopen();
    const candidate = candidateRepo.findByConnectionAndExternalId(connection.id, externalId)!;
    connectionRepo.update(connection.id, { autoImport: true });

    deliver("closed", { updated_at: "2026-01-04T00:00:00Z", state: "closed" });
    deliver("edited", { updated_at: olderTime, title: "Old open snapshot" });

    expect(candidateRepo.getById(candidate.id)).toEqual(candidate);
    expect(linkRepo.findByConnectionAndExternalId(connection.id, externalId)).toBeNull();
    expect(missionRepo.getMissionsByHabitatId(habitatId).missions).toEqual([]);
    expect(getDb().select().from(missionEvents).all()).toEqual([]);
  });

  it.each([
    { delivery: "equal-time", timestamp: "2026-01-02T19:00:00-05:00", watermark: "2026-01-02T19:00:00-05:00" },
    { delivery: "later", timestamp: "2026-01-04T00:00:00Z", watermark: "2026-01-04T00:00:00Z" },
    { delivery: "undated", timestamp: undefined, watermark: newerTime },
    { delivery: "invalid-time", timestamp: "2026-02-30T00:00:00Z", watermark: newerTime },
  ])("admits a $delivery snapshot with the known provider time after the toggle", ({ timestamp, watermark }) => {
    const connection = connect(false);
    deliverReopen();
    const candidate = candidateRepo.findByConnectionAndExternalId(connection.id, externalId)!;
    connectionRepo.update(connection.id, { autoImport: true });

    deliver("edited", { updated_at: timestamp, title: "Admitted edit" });

    const admitted = readLinkedState(connection.id);
    expect(admitted.link).toMatchObject({ externalStatus: "open", externalUpdatedAt: watermark });
    expect(admitted.mission).toMatchObject({ title: "Admitted edit", status: "not_started" });
    expect(admitted.audit.map((event) => event.action)).toEqual(["created"]);

    deliverOlderClose();

    expect(readLinkedState(connection.id)).toEqual(admitted);
    expect(candidateRepo.getById(candidate.id)).toEqual(candidate);
  });

  it("uses the candidate refresh that committed just before automatic admission began", () => {
    const connection = connect(false);
    deliver("opened", { updated_at: olderTime });
    const candidate = candidateRepo.findByConnectionAndExternalId(connection.id, externalId)!;
    connectionRepo.update(connection.id, { autoImport: true });

    const db = getDb();
    const run = db.run.bind(db);
    // Model a candidate refresh completing just before SQLite takes the write reservation.
    const begin = vi.spyOn(db, "run").mockImplementationOnce((query) => {
      candidateRepo.update(candidate.id, { externalUpdatedAt: newerTime, sourceTitle: "Newer candidate" });
      return run(query);
    });
    try {
      deliver("edited", { updated_at: olderTime, title: "Delayed open" });
    } finally {
      begin.mockRestore();
    }

    expect(candidateRepo.getById(candidate.id)).toMatchObject({
      externalUpdatedAt: newerTime, sourceTitle: "Newer candidate", reviewStatus: "new",
    });
    expect(linkRepo.findByConnectionAndExternalId(connection.id, externalId)).toBeNull();
    expect(missionRepo.getMissionsByHabitatId(habitatId).missions).toEqual([]);
    expect(getDb().select().from(missionEvents).all()).toEqual([]);
  });

  it("accepts an open issue without a usable initial provider time", () => {
    const connection = connect(true);
    deliver("opened", { updated_at: "2026-02-30T00:00:00Z" });
    expect(readLinkedState(connection.id).link.externalUpdatedAt).toBeNull();

    deliverReopen();

    expect(readLinkedState(connection.id)).toMatchObject({
      link: { externalUpdatedAt: newerTime }, mission: { title: "Reopened issue" },
    });
  });

  it("preserves the warning and Mission state when a stale open follows a guarded close", () => {
    const connection = connect(true);
    deliverReopen();
    const { link } = readLinkedState(connection.id);
    taskRepo.createTask({ missionId: link.missionId, title: "Active task", createdBy: "user1" });
    const guardedClose = { updated_at: "2026-01-04T00:00:00Z", state: "closed" } as const;
    deliver("closed", guardedClose);

    const warned = readLinkedState(connection.id);
    expect(warned.link).toMatchObject({ externalStatus: "closed", syncStatus: "warning" });
    expect(warned.mission?.status).toBe("not_started");
    expect(warned.mission?.labels).toContain("external-closed");
    expect(warned.audit.some((event) => event.action === "status_changed")).toBe(false);

    deliverReopen();
    expect(readLinkedState(connection.id)).toEqual(warned);

    deliver("closed", { ...guardedClose, updated_at: undefined });
    expect(readLinkedState(connection.id)).toEqual(warned);
  });

  it("counts a stale GitHub pull snapshot as skipped after a newer webhook", async () => {
    const connection = connect(true);
    deliverReopen();
    const before = readLinkedState(connection.id);
    const issue = {
      ...makePayload().issue,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: olderTime,
      title: "Old pull snapshot",
    };

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json([issue])));
    try {
      const receipt = await syncConnection(connection.id, "manual", githubAdapter);
      expect(receipt).toMatchObject({
        status: "success", skippedCount: 1, updatedCount: 0, failedCount: 0,
      });
      expect(readLinkedState(connection.id)).toEqual(before);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses the stored provider time when automatic admission finds the link after an initial miss", () => {
    const connection = connect(true);
    deliverReopen();
    const before = readLinkedState(connection.id);

    // Simulate only the initial read missing a concurrent admission. The transaction
    // and its second lookup still use the real linked Mission in SQLite.
    const initialRead = vi.spyOn(linkRepo, "findByConnectionAndExternalId").mockReturnValueOnce(null);
    try {
      deliver("edited", { updated_at: olderTime, title: "Old edit" });
      expect(initialRead).toHaveBeenCalledTimes(2);
    } finally {
      initialRead.mockRestore();
    }

    expect(readLinkedState(connection.id)).toEqual(before);
    expect(missionRepo.getMissionsByHabitatId(habitatId).missions).toHaveLength(1);
  });

  describe("served GitHub issues route", () => {
    let app: HttpRuntimeHandle;

    beforeEach(async () => {
      app = await createHttpApplication({ logger: false });
      await app.installPluginRoutes([]);
      await app.finalize();
    });

    afterEach(async () => {
      await app.close();
    });

    async function send(action: string, issue: Partial<NonNullable<GitHubWebhookPayload["issue"]>>) {
      const payload = makePayload({ action });
      const body = JSON.stringify({ ...payload, issue: { ...payload.issue, ...issue } });
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/webhooks/github/issues",
        headers: {
          "content-type": "application/json",
          "x-github-event": "issues",
          "x-hub-signature-256": signPayload(body, secret),
        },
        payload: body,
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe("OK");
    }

    it.each([
      {
        fault: "status audit",
        trigger: sql`CREATE TEMP TRIGGER reject_issue_write BEFORE INSERT ON mission_events
                      WHEN NEW.action = 'status_changed' BEGIN SELECT RAISE(ABORT, 'test issue audit failure'); END`,
      },
      {
        fault: "link update",
        trigger: sql`CREATE TEMP TRIGGER reject_issue_write BEFORE UPDATE ON external_issue_links
                      BEGIN SELECT RAISE(ABORT, 'test issue link failure'); END`,
      },
      {
        fault: "silently ignored link update",
        trigger: sql`CREATE TEMP TRIGGER reject_issue_write BEFORE UPDATE ON external_issue_links
                      BEGIN SELECT RAISE(IGNORE); END`,
      },
    ])("rolls back the linked Mission snapshot after a $fault fault", async ({ trigger }) => {
      const connection = connect(true);
      await send("opened", { updated_at: olderTime });
      const before = readLinkedState(connection.id);
      const db = getDb();
      db.run(trigger);
      const close = {
        updated_at: newerTime, title: "Current close", state: "closed" as const, labels: [{ name: "current" }],
      };
      try {
        await send("closed", close);
        expect(readLinkedState(connection.id)).toEqual(before);
      } finally {
        db.run(sql`DROP TRIGGER reject_issue_write`);
      }

      await send("closed", close);
      const closed = readLinkedState(connection.id);
      expect(closed.mission).toMatchObject({ title: "Current close", status: "done", labels: ["external:github", "current"] });
      expect(closed.link).toMatchObject({ externalStatus: "closed", externalUpdatedAt: newerTime });
      expect(closed.audit.map((event) => event.action).toSorted()).toEqual(["created", "status_changed", "updated"]);

      await send("edited", { updated_at: olderTime, title: "Delayed open" });
      expect(readLinkedState(connection.id)).toEqual(closed);
    });

    it("keeps the admission watermark when the post-commit creation audit fails", async () => {
      const connection = connect(false);
      await send("opened", { updated_at: newerTime });
      const candidate = candidateRepo.findByConnectionAndExternalId(connection.id, externalId)!;
      connectionRepo.update(connection.id, { autoImport: true });
      const db = getDb();
      db.run(sql`CREATE TEMP TRIGGER reject_issue_creation BEFORE INSERT ON mission_events
                 WHEN NEW.action = 'created' BEGIN SELECT RAISE(ABORT, 'test issue creation audit failure'); END`);
      try {
        await send("edited", { updated_at: undefined, title: "Admitted edit" });
      } finally {
        db.run(sql`DROP TRIGGER reject_issue_creation`);
      }

      expect(linkRepo.findByConnectionAndExternalId(connection.id, externalId))
        .toMatchObject({ externalStatus: "open", externalUpdatedAt: newerTime });
      const admitted = readLinkedState(connection.id);
      expect(admitted.mission).toMatchObject({ title: "Admitted edit", status: "not_started" });
      expect(admitted.audit).toEqual([]);

      await send("closed", { updated_at: olderTime, state: "closed", title: "Delayed close" });
      expect(readLinkedState(connection.id)).toEqual(admitted);

      await send("edited", { updated_at: newerTime, title: "Equal-time edit after admission" });
      const updated = readLinkedState(connection.id);
      expect(updated.link).toMatchObject({ id: admitted.link.id, externalUpdatedAt: newerTime });
      expect(updated.mission).toMatchObject({ id: admitted.mission?.id, title: "Equal-time edit after admission" });
      expect(updated.audit.map((event) => event.action)).toEqual(["updated"]);
      expect(candidateRepo.getById(candidate.id)).toEqual(candidate);
    });

    it("records a failed pull issue when the linked snapshot cannot commit", async () => {
      const connection = connect(true);
      await send("opened", { updated_at: olderTime });
      const before = readLinkedState(connection.id);
      const db = getDb();
      db.run(sql`CREATE TEMP TRIGGER reject_pull_update BEFORE UPDATE ON external_issue_links
                 BEGIN SELECT RAISE(ABORT, 'test pull link failure'); END`);
      const issue = { ...makePayload().issue, updated_at: newerTime, title: "Failed pull edit" };
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json([issue])));
      try {
        const receipt = await syncConnection(connection.id, "manual", githubAdapter);
        const failed = { status: "failed", createdCount: 0, updatedCount: 0, skippedCount: 0, failedCount: 1 };
        expect(receipt).toMatchObject(failed);
        expect(syncRunRepo.getById(receipt.syncRunId)).toMatchObject(failed);
        expect(readLinkedState(connection.id)).toEqual(before);
      } finally {
        vi.unstubAllGlobals();
        db.run(sql`DROP TRIGGER reject_pull_update`);
      }
    });

    it.each([true, false])("skips an older pull after a signed webhook lands during the fetch (autoImport=%s)", async (autoImport) => {
      const connection = connect(autoImport);
      await send("opened", { updated_at: "2026-01-01T00:00:00Z" });
      const fetched = Promise.withResolvers<Response>();
      const fetchStarted = Promise.withResolvers<void>();
      vi.stubGlobal("fetch", vi.fn(() => {
        fetchStarted.resolve();
        return fetched.promise;
      }));
      const pull = syncConnection(connection.id, "manual", githubAdapter);
      const oldIssue = { ...makePayload().issue, updated_at: olderTime, title: "Delayed pull" };
      try {
        await fetchStarted.promise;
        await send("reopened", { updated_at: newerTime, title: "Newer webhook" });
        const read = () => autoImport
          ? readLinkedState(connection.id)
          : candidateRepo.findByConnectionAndExternalId(connection.id, externalId);
        const newer = read();
        expect(newer).toMatchObject(autoImport
          ? { link: { externalUpdatedAt: newerTime }, mission: { title: "Newer webhook" } }
          : { externalUpdatedAt: newerTime, sourceTitle: "Newer webhook" });
        fetched.resolve(Response.json([oldIssue]));
        expect(await pull).toMatchObject({ status: "success", skippedCount: 1, updatedCount: 0 });
        expect(read()).toEqual(newer);
      } finally {
        fetched.resolve(Response.json([oldIssue]));
        await pull;
        vi.unstubAllGlobals();
      }
    });
  });
});

describe("handleGitHubIssueWebhook plural dispatch", () => {
  // normalizeWebhookIssue keys candidates on issue.node_id, not the numeric id.
  const EXTERNAL_ID = "NODE_12345";

  function makeConnection(
    id: string,
    overrides: Partial<Parameters<typeof connectionRepo.create>[0]> = {},
  ) {
    return connectionRepo.create({
      habitatId,
      provider: "github",
      name: `Connection ${id}`,
      authMethod: "pat",
      repositoryOwner: "acme",
      repositoryName: "repo",
      createdBy: "user1",
      ...overrides,
    });
  }

  it("delivers one connection-scoped intake candidate to every enabled same-repository connection whose secret verifies", () => {
    const habitatA = habitatRepo.createHabitat({ name: "Habitat A" });
    const habitatB = habitatRepo.createHabitat({ name: "Habitat B" });
    const connA = makeConnection("A", { habitatId: habitatA.id, webhookSecret: "shared-secret" });
    const connB = makeConnection("B", { habitatId: habitatB.id, webhookSecret: "shared-secret" });
    // Same repository and secret, but disabled — must receive nothing.
    const connDisabled = makeConnection("D", { webhookSecret: "shared-secret", enabled: false });

    const payload = makePayload();
    const rawBody = JSON.stringify(payload);
    const result = handleGitHubIssueWebhook(rawBody, signPayload(rawBody, "shared-secret"), payload);

    expect(result.statusCode).toBe(200);
    expect(result.body).toBe("OK");
    const candidateA = candidateRepo.findByConnectionAndExternalId(connA.id, EXTERNAL_ID);
    const candidateB = candidateRepo.findByConnectionAndExternalId(connB.id, EXTERNAL_ID);
    expect(candidateA).toBeTruthy();
    expect(candidateB).toBeTruthy();
    expect(candidateA!.habitatId).toBe(habitatA.id);
    expect(candidateB!.habitatId).toBe(habitatB.id);
    expect(candidateRepo.findByConnectionAndExternalId(connDisabled.id, EXTERNAL_ID)).toBeFalsy();
  });

  it("skips a wrong-secret connection while valid connections still dispatch", () => {
    const conn1 = makeConnection("1", { webhookSecret: "shared-secret" });
    const conn2 = makeConnection("2", { webhookSecret: "wrong-secret" });
    const conn3 = makeConnection("3", { webhookSecret: "shared-secret" });

    const payload = makePayload();
    const rawBody = JSON.stringify(payload);
    const result = handleGitHubIssueWebhook(rawBody, signPayload(rawBody, "shared-secret"), payload);

    expect(result.statusCode).toBe(200);
    expect(result.body).toBe("OK");
    expect(candidateRepo.findByConnectionAndExternalId(conn1.id, EXTERNAL_ID)).toBeTruthy();
    expect(candidateRepo.findByConnectionAndExternalId(conn2.id, EXTERNAL_ID)).toBeFalsy();
    expect(candidateRepo.findByConnectionAndExternalId(conn3.id, EXTERNAL_ID)).toBeTruthy();
  });

  it("contains a first connection's processing failure and still dispatches the second", () => {
    // autoImport with no non-terminal column in its habitat makes
    // syncExternalIssue throw before any write — a genuine production-path
    // failure for the FIRST match that must not suppress the second.
    const habitatNoColumns = habitatRepo.createHabitat({ name: "Columnless Habitat" });
    const connA = makeConnection("A", {
      habitatId: habitatNoColumns.id,
      webhookSecret: "shared-secret",
      autoImport: true,
    });
    const connB = makeConnection("B", { webhookSecret: "shared-secret" });

    const payload = makePayload();
    const rawBody = JSON.stringify(payload);
    const result = handleGitHubIssueWebhook(rawBody, signPayload(rawBody, "shared-secret"), payload);

    // Fail-soft response contract is unchanged.
    expect(result.statusCode).toBe(200);
    expect(result.body).toBe("OK");
    expect(candidateRepo.findByConnectionAndExternalId(connB.id, EXTERNAL_ID)).toBeTruthy();
    // The failing connection left no partial domain state behind.
    expect(missionRepo.getMissionsByHabitatId(habitatNoColumns.id).missions).toHaveLength(0);
    expect(candidateRepo.findByConnectionAndExternalId(connA.id, EXTERNAL_ID)).toBeFalsy();
  });
});
