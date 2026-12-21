import { describe, it, expect, vi } from "vitest";
import { getDb } from "../db/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskRepo from "../repositories/task.js";
import * as evidenceRepo from "../repositories/codeEvidenceRepository.js";
import * as effortRepo from "../repositories/effortEntry.js";
import * as commentRepo from "../repositories/comment.js";
import { applyComments } from "../services/importManifest/domainHandlers/comments.js";
import { codeEvidenceLinks, columns, effortEntries, habitats, missionComments, missions, taskComments, tasks } from "../db/schema/index.js";

/** Shared instant-window cases for code evidence, effort entries, and comments,
 * registered once per driver by authoringWindowListsInstant.test.ts (sql.js)
 * and authoringWindowListsInstantFileDb.test.ts (better-sqlite3). */
const SINCE = "2026-06-09T12:00:00.000Z";
const FROM = "2026-06-09T00:00:00.000Z";
const TO = "2026-06-09T12:00:00.000Z";

const SINCE_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["space-after", "2026-06-09 12:00:01"],
  ["iso-after", "2026-06-09T12:00:01.000Z"],
  ["offset-after", "2026-06-09T17:30:01+05:30"],
  ["compact-after", "2026-06-09T17:30:01+0530"],
  ["lower-z-after", "2026-06-09T12:00:01z"],
  ["date-after", "2026-06-10"],
  ["date-before", "2026-06-09"],
  ["at-space", "2026-06-09 12:00:00"],
  ["at-iso", "2026-06-09T12:00:00.000Z"],
  ["at-offset", "2026-06-09T17:30:00+05:30"],
  ["invalid", "not-a-timestamp"],
];
const SINCE_LISTED = ["compact-after", "date-after", "iso-after", "lower-z-after", "offset-after", "space-after"];

const BETWEEN_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["date-from", "2026-06-09"],
  ["iso-from", "2026-06-09T00:00:00.000Z"],
  ["compact-from", "2026-06-09T05:30:00+0530"],
  ["space-mid", "2026-06-09 06:00:00"],
  ["lower-z-mid", "2026-06-09T06:00:00z"],
  ["iso-to", "2026-06-09T12:00:00.000Z"],
  ["offset-to", "2026-06-09T17:30:00+05:30"],
  ["before-from", "2026-06-08 23:59:59"],
  ["after-to", "2026-06-09T12:00:01z"],
  ["invalid", "not-a-timestamp"],
];
const BETWEEN_LISTED = ["compact-from", "date-from", "iso-from", "iso-to", "lower-z-mid", "offset-to", "space-mid"];

const ORDER_ROWS: ReadonlyArray<readonly [string, string]> = [
  ["tie-a", "2026-06-09 12:00:07"],
  ["tie-b", "2026-06-09T12:00:07.000Z"],
  ["subms-07a", "2026-06-09T12:00:07.0001Z"],
  ["subms-07b", "2026-06-09T12:00:07.0004Z"],
  ["latest-space", "2026-06-09 12:00:09"],
  ["east-08", "2026-06-09T17:30:08+05:30"],
];

export function clearAuthoringWindowTables() {
  const db = getDb();
  for (const t of [codeEvidenceLinks, effortEntries, taskComments, missionComments, tasks, missions, columns, habitats]) {
    db.delete(t).run();
  }
}

function setupScope(label: string) {
  const habitat = habitatRepo.createHabitat({ name: `AW ${label}` });
  const column = columnRepo.createColumn({ habitatId: habitat.id, name: "Todo", order: 0 });
  const mission = missionRepo.createMission({ habitatId: habitat.id, columnId: column.id, title: label, createdBy: "h" });
  const task = taskRepo.createTask({ missionId: mission.id, title: label, createdBy: "h" });
  return { habitatId: habitat.id, missionId: mission.id, taskId: task.id };
}

type Family = "evidence" | "effort" | "comments";
const FAMILIES: readonly Family[] = ["evidence", "effort", "comments"];
const sources = (family: Family): readonly ("task" | "mission")[] => (family === "effort" ? ["task"] : ["task", "mission"]);

function seed(family: Family, target: { missionId: string; taskId: string }, [id, ts]: readonly [string, string], source: "task" | "mission" = "task") {
  const db = getDb();
  if (family === "evidence") {
    db.insert(codeEvidenceLinks).values({
      id,
      targetType: source,
      targetId: source === "task" ? target.taskId : target.missionId,
      evidenceType: "commit",
      linkSource: "api",
      linkedByType: "human",
      linkedById: "h",
      linkedAt: ts,
    }).run();
  } else if (family === "effort") {
    db.insert(effortEntries).values({ id, taskId: target.taskId, actorType: "human", actorId: "h", minutes: 5, source: "manual", recordedAt: ts }).run();
  } else if (source === "task") {
    db.insert(taskComments).values({ id, taskId: target.taskId, authorType: "human", authorId: "h", content: id, createdAt: ts, updatedAt: ts }).run();
  } else {
    db.insert(missionComments).values({ id, missionId: target.missionId, authorType: "human", authorId: "h", content: id, createdAt: ts, updatedAt: ts }).run();
  }
}

function listSince(family: Family, habitatId: string, since: string, limit = 100): string[] {
  if (family === "evidence") return evidenceRepo.listByHabitatSince(habitatId, since, limit).map((r) => String(r.id));
  if (family === "effort") return effortRepo.listByHabitatSince(habitatId, since, limit).map((r) => r.id);
  return commentRepo.listByHabitatSince(habitatId, since, limit).map((r) => r.id);
}

function listBetween(family: Family, habitatId: string, from: string, to: string, limit = 100): string[] {
  if (family === "evidence") return evidenceRepo.listByHabitatBetween(habitatId, from, to, limit).map((r) => String(r.id));
  if (family === "effort") return effortRepo.listByHabitatBetween(habitatId, from, to, limit).map((r) => r.id);
  return commentRepo.listByHabitatBetween(habitatId, from, to, limit).map((r) => r.id);
}

export function registerAuthoringWindowListCases() {
  describe("authoring window lists by instant", () => {
    it.each(FAMILIES)("%s Since: strict > by instant across spellings, excludes equal and invalid", (family) => {
      const scope = setupScope(`${family} since`);
      const srcs = sources(family);
      for (const src of srcs) for (const [id, ts] of SINCE_ROWS) seed(family, scope, [`${src}-${id}`, ts], src);
      expect(listSince(family, scope.habitatId, SINCE).toSorted()).toEqual(srcs.flatMap((src) => SINCE_LISTED.map((id) => `${src}-${id}`)).toSorted());
    });

    it.each(FAMILIES)("%s Between: inclusive [from, to] by instant across spellings, excludes outside and invalid", (family) => {
      const scope = setupScope(`${family} between`);
      const srcs = sources(family);
      for (const src of srcs) for (const [id, ts] of BETWEEN_ROWS) seed(family, scope, [`${src}-${id}`, ts], src);
      expect(listBetween(family, scope.habitatId, FROM, TO).toSorted()).toEqual(srcs.flatMap((src) => BETWEEN_LISTED.map((id) => `${src}-${id}`)).toSorted());
    });

    it.each(FAMILIES)("%s capped page: instant desc with id desc tiebreaker under mixed spellings", (family) => {
      for (const src of sources(family)) {
        const scope = setupScope(`${family} ${src} order`);
        for (const [id, ts] of ORDER_ROWS) seed(family, scope, [`${src}-${id}`, ts], src);
        expect(listSince(family, scope.habitatId, SINCE, 2)).toEqual([`${src}-latest-space`, `${src}-east-08`]);
        expect(listBetween(family, scope.habitatId, FROM, "2026-06-09T12:00:10.000Z", 2)).toEqual([`${src}-latest-space`, `${src}-east-08`]);
        expect(listSince(family, scope.habitatId, SINCE, 3)).toEqual([`${src}-latest-space`, `${src}-east-08`, `${src}-subms-07b`]);
        expect(listBetween(family, scope.habitatId, FROM, "2026-06-09T12:00:10.000Z", 3)).toEqual([`${src}-latest-space`, `${src}-east-08`, `${src}-subms-07b`]);
      }
    });

    it.each(["evidence", "comments"] as const)("%s combined page: merges task and mission rows by instant desc then id desc before slice", (family) => {
      const scope = setupScope(`${family} combined`);
      seed(family, scope, ["mission-latest", "2026-06-09 12:00:09"], "mission");
      seed(family, scope, ["task-mid", "2026-06-09T17:30:08+05:30"], "task");
      seed(family, scope, ["tie-a", "2026-06-09 12:00:07"], "task");
      seed(family, scope, ["tie-b", "2026-06-09T12:00:07.000Z"], "mission");
      expect(listSince(family, scope.habitatId, SINCE, 3)).toEqual(["mission-latest", "task-mid", "tie-b"]);
      expect(listBetween(family, scope.habitatId, FROM, "2026-06-09T12:00:10.000Z", 3)).toEqual(["mission-latest", "task-mid", "tie-b"]);
    });

    it.each(FAMILIES)("%s finer bounds: strict since at .1234Z, inclusive between [.1234Z, .12341Z]", (family) => {
      const scope = setupScope(`${family} fine`);
      const srcs = sources(family);
      const rows: ReadonlyArray<readonly [string, string]> = [
        ["fine-before", "2026-06-09T12:00:00.1233Z"],
        ["fine-eq", "2026-06-09T12:00:00.1234Z"],
        ["fine-eq-space", "2026-06-09 12:00:00.12340"],
        ["fine-mid", "2026-06-09T12:00:00.123405Z"],
        ["fine-to", "2026-06-09T12:00:00.12341Z"],
        ["fine-after", "2026-06-09T12:00:00.12342Z"],
      ];
      for (const src of srcs) for (const row of rows) seed(family, scope, [`${src}-${row[0]}`, row[1]], src);
      expect(listSince(family, scope.habitatId, "2026-06-09T12:00:00.1234Z").toSorted())
        .toEqual(srcs.flatMap((src) => ["fine-after", "fine-mid", "fine-to"].map((id) => `${src}-${id}`)).toSorted());
      expect(listBetween(family, scope.habitatId, "2026-06-09T12:00:00.1234Z", "2026-06-09T12:00:00.12341Z").toSorted())
        .toEqual(srcs.flatMap((src) => ["fine-eq", "fine-eq-space", "fine-mid", "fine-to"].map((id) => `${src}-${id}`)).toSorted());
    });

    it("comments writers: createComment ISO control beside manifest-imported verbatim space timestamp", () => {
      const scope = setupScope("comment writers");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-06-09T12:00:02.000Z"));
      let created;
      try { created = commentRepo.createComment({ taskId: scope.taskId, authorType: "human", authorId: "h", content: "iso" }); }
      finally { vi.useRealTimers(); }
      applyComments(getDb(), {
        comments: [{
          sourceId: "c1", commentServerId: "imported-space", taskSourceId: "t1", parentRef: { kind: "task", sourceId: "t1" },
          taskServerId: scope.taskId, parentCommentSourceId: null, parentCommentServerId: null, missionServerId: null,
          content: "imported", author: { resolvedActorId: "h", importedAttribution: "h" }, authorType: "human", authoredAt: "2026-06-09 12:00:03",
        }],
      }, { mode: "new", targetHabitatId: scope.habitatId, identityMap: { sourceToServer: new Map(), existingBySourceKey: new Map() }, existingHabitatSnapshot: null });
      expect(commentRepo.listByHabitatSince(scope.habitatId, SINCE, 10).map((r) => [r.id, r.createdAt])).toEqual([
        ["imported-space", "2026-06-09 12:00:03"],
        [created.id, "2026-06-09T12:00:02.000Z"],
      ]);
    });
  });
}
