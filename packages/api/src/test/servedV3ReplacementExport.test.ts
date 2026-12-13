/**
 * Served replacement-declared v3 Habitat export regressions.
 *
 * Exercises the finalized production HTTP application against disposable
 * native SQLite, including exact Task/Mission comment ownership for duplicate
 * Task titles, column policy fidelity, and the legacy v2 compatibility controls.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";

import { closeDb, getDb, initDb } from "../db/index.js";
import { columns, habitats, importAttempts, missionComments, missionTemplates, missions, taskComments, tasks, taskWorkflowGates, users } from "../db/schema/index.js";
import { createHttpApplication, type HttpRuntimeHandle } from "../httpApp.js";
import { getJwtSecret } from "../middleware/jwt-verification.js";
import { createAgent } from "../repositories/agent.js";
import * as commentRepo from "../repositories/comment.js";
import * as dependencyRepo from "../repositories/dependency.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as missionCommentRepo from "../repositories/featureComment.js";
import * as memberRepo from "../repositories/teamMember.js";
import * as missionRepo from "../repositories/mission.js";
import * as orgRepo from "../repositories/organization.js";
import * as subtaskRepo from "../repositories/subtask.js";
import * as taskRepo from "../repositories/task.js";
import * as teamRepo from "../repositories/team.js";
import * as templateRepo from "../repositories/template.js";
import { areAllWorkflowGatesSatisfied } from "../repositories/workflow.js";
import { createHabitat } from "../services/habitatService.js";
import { exportHabitatManifest } from "../services/habitatManifestExporter.js";
import type { HabitatImportManifest } from "../services/importManifest/types.js";

let app: HttpRuntimeHandle;
let tempDir: string;
let adminId: string;
let authHeader: { authorization: string };

const priorEnv = Object.fromEntries(
  ["SLACK_SIGNING_SECRET", "DISCORD_PUBLIC_KEY", "ORCY_REGISTRATION_TOKEN", "HOST"].map((key) => [
    key,
    process.env[key],
  ]),
);

function seedPopulatedHabitat(name = "Served v3 Source") {
  const { habitat } = createHabitat({ name, defaultColumns: true });
  const columns = habitatRepo.getHabitatWithColumnsAndTasks(habitat.id)!.columns;
  const todo = columns.find((column) => column.name === "Todo") ?? columns[0]!;
  const beta = missionRepo.createMission({
    habitatId: habitat.id,
    columnId: todo.id,
    title: "Mission Beta",
    priority: "medium",
    createdBy: adminId,
  });
  const alpha = missionRepo.createMission({
    habitatId: habitat.id,
    columnId: todo.id,
    title: "Mission Alpha",
    priority: "high",
    dependsOn: [beta.id],
    createdBy: adminId,
  });
  const sameMissionIntended = taskRepo.createTask({
    missionId: alpha.id,
    title: "Review",
    description: "same-mission-intended",
    createdBy: adminId,
  });
  const sameMissionSibling = taskRepo.createTask({
    missionId: alpha.id,
    title: "Review",
    description: "same-mission-sibling",
    createdBy: adminId,
  });
  const otherMissionIntended = taskRepo.createTask({
    missionId: beta.id,
    title: "Review",
    description: "other-mission-intended",
    createdBy: adminId,
  });
  dependencyRepo.addTaskDependency(sameMissionSibling.id, sameMissionIntended.id);
  subtaskRepo.createSubtask({ taskId: sameMissionIntended.id, title: "Checklist item", order: 0 });
  commentRepo.createComment({
    taskId: sameMissionIntended.id,
    content: "same-mission-comment",
    authorType: "human",
    authorId: adminId,
  });
  commentRepo.createComment({
    taskId: otherMissionIntended.id,
    content: "other-mission-comment",
    authorType: "human",
    authorId: adminId,
  });
  const missionParent = missionCommentRepo.createComment({
    missionId: alpha.id,
    content: "mission-parent-comment",
    authorType: "human",
    authorId: adminId,
  });
  missionCommentRepo.createComment({
    missionId: alpha.id,
    parentId: missionParent.id,
    content: "mission-child-comment",
    authorType: "human",
    authorId: adminId,
  });
  templateRepo.createTemplate({
    habitatId: habitat.id,
    name: "Round-trip template",
    titlePattern: "Templated Mission",
    createdBy: adminId,
  });
  return {
    habitatId: habitat.id,
    alphaId: alpha.id,
    betaId: beta.id,
    sameMissionIntendedId: sameMissionIntended.id,
    sameMissionSiblingId: sameMissionSibling.id,
    otherMissionIntendedId: otherMissionIntended.id,
  };
}

function createTarget(name = "Replacement Target"): string {
  const { habitat } = createHabitat({ name, defaultColumns: true });
  const column = habitatRepo.getHabitatWithColumnsAndTasks(habitat.id)!.columns[0]!;
  const mission = missionRepo.createMission({
    habitatId: habitat.id,
    columnId: column.id,
    title: "Old Target Mission",
    createdBy: adminId,
  });
  taskRepo.createTask({ missionId: mission.id, title: "Old Target Task", createdBy: adminId });
  return habitat.id;
}

async function getExport(habitatId: string, query = "") {
  return app.inject({
    method: "GET",
    url: `/api/habitats/${habitatId}/export${query}`,
    headers: authHeader,
  });
}

async function replaceHabitat(habitatId: string, payload: unknown) {
  return app.inject({
    method: "POST",
    url: `/api/habitats/${habitatId}/import`,
    headers: authHeader,
    payload: payload as Record<string, unknown>,
  });
}

function readColumnPolicies(habitatId: string) {
  return getDb()
    .select({ name: columns.name, autoAdvance: columns.autoAdvance, requiresClaim: columns.requiresClaim })
    .from(columns)
    .where(eq(columns.habitatId, habitatId))
    .orderBy(columns.order)
    .all();
}

beforeEach(async () => {
  process.env.SLACK_SIGNING_SECRET ??= randomBytes(16).toString("hex");
  process.env.DISCORD_PUBLIC_KEY ??= randomBytes(32).toString("hex");
  process.env.ORCY_REGISTRATION_TOKEN ??= randomBytes(16).toString("hex");
  delete process.env.HOST;
  tempDir = mkdtempSync(join(tmpdir(), "orcy-served-v3-replacement-"));
  await initDb(join(tempDir, "orcy.sqlite"));
  adminId = randomUUID();
  getDb()
    .insert(users)
    .values({ id: adminId, username: `admin-${adminId}`, passwordHash: "x", role: "admin" })
    .run();
  const token = jwt.sign(
    { sub: adminId, username: `admin-${adminId}`, role: "admin" },
    getJwtSecret(),
    { issuer: "orcy", expiresIn: "1h" },
  );
  authHeader = { authorization: `Bearer ${token}` };
  app = await createHttpApplication({ logger: false });
  await app.installPluginRoutes([]);
  await app.finalize();
}, 120_000);

afterEach(async () => {
  try {
    await app?.close();
  } finally {
    closeDb();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(priorEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

describe("served replacement-declared v3 Habitat export", () => {
  it("keeps v2 as the default and rejects invalid or incomplete format/mode selections", async () => {
    const { habitatId } = seedPopulatedHabitat();
    const defaultResponse = await getExport(habitatId);
    expect(defaultResponse.statusCode).toBe(200);
    expect(defaultResponse.json()).toMatchObject({ version: 2 });
    expect(defaultResponse.json()).not.toHaveProperty("mode");
    expect(defaultResponse.json()).not.toHaveProperty("domains");

    for (const query of [
      "?format=bogus",
      "?format=v3",
      "?format=v3&mode=new",
      "?format=v3&mode=bogus",
      "?format=full&mode=replacement",
      "?mode=replacement",
    ]) {
      const response = await getExport(habitatId, query);
      expect(response.statusCode, `${query}: ${response.body}`).toBe(400);
    }
    expect((await getExport(habitatId)).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: `/api/habitats/${habitatId}/export` })).statusCode).toBe(401);
  });

  it("validates v3 include selections while leaving v2 unknown names accepted", async () => {
    const { habitatId } = seedPopulatedHabitat();
    for (const testCase of [
      { include: "comments", message: "requires include=missions" },
      { include: "columns", message: "include=columns requires include=missions" },
      { include: "columns,templates", message: "include=columns requires include=missions" },
      { include: "missions", message: "requires include=columns" },
      { include: "missions,comments", message: "requires include=columns" },
      { include: "missionz", message: "Unknown v3 export include section" },
    ]) {
      const response = await getExport(
        habitatId,
        `?format=v3&mode=replacement&include=${testCase.include}`,
      );
      expect(response.statusCode, `${testCase.include}: ${response.body}`).toBe(400);
      expect(response.body).toContain(testCase.message);
    }

    const settingsOnly = await getExport(habitatId, "?format=v3&mode=replacement&include=");
    expect(settingsOnly.statusCode, settingsOnly.body).toBe(200);
    expect(Object.keys(settingsOnly.json().domains)).toEqual(["habitatSettings"]);

    const legacyUnknown = await getExport(habitatId, "?include=missionz");
    expect(legacyUnknown.statusCode, legacyUnknown.body).toBe(200);
    expect(legacyUnknown.json().version).toBe(2);
  });

  it.each(["/api/v1", "/api"])("enforces Habitat access for both formats at %s", async (prefix) => {
    const memberId = randomUUID();
    const outsiderId = randomUUID();
    getDb()
      .insert(users)
      .values([
        { id: memberId, username: `member-${memberId}`, passwordHash: "x", role: "editor" },
        { id: outsiderId, username: `outsider-${outsiderId}`, passwordHash: "x", role: "editor" },
      ])
      .run();
    const org = orgRepo.createOrganization({ name: "Export Org", slug: randomUUID() });
    const team = teamRepo.createTeam({ organizationId: org.id, name: "Export Team", slug: randomUUID() });
    memberRepo.addMember({ teamId: team.id, userId: memberId, role: "member" });
    const teamHabitat = habitatRepo.createHabitat({ name: "Team Export", teamId: team.id });
    const { habitat: personalHabitat } = createHabitat({ name: "Personal Export", defaultColumns: true });
    const tokenFor = (userId: string) => ({
      authorization: `Bearer ${jwt.sign({ sub: userId, username: `user-${userId}`, role: "editor" }, getJwtSecret(), { issuer: "orcy", expiresIn: "1h" })}`,
    });
    const read = (habitatId: string, userId: string, query = "") =>
      app.inject({
        method: "GET",
        url: `${prefix}/habitats/${habitatId}/export${query}`,
        headers: tokenFor(userId),
      });

    for (const query of ["", "?format=v3&mode=replacement"]) {
      expect((await read(teamHabitat.id, memberId, query)).statusCode).toBe(200);
      const denied = await read(teamHabitat.id, outsiderId, query);
      expect(denied.statusCode).toBe(403);
      expect(denied.body).not.toContain("Team Export");
      expect((await read(randomUUID(), memberId, query)).statusCode).toBe(404);
      expect((await read(personalHabitat.id, outsiderId, query)).statusCode).toBe(200);
      const anonymous = await app.inject({
        method: "GET",
        url: `${prefix}/habitats/${teamHabitat.id}/export${query}`,
      });
      expect(anonymous.statusCode).toBe(401);
    }
  });

  it("declares only selected domains for replacement and never fabricates empty child dispositions", async () => {
    const { habitatId } = seedPopulatedHabitat();
    const response = await getExport(
      habitatId,
      "?format=v3&mode=replacement&include=templates",
    );
    expect(response.statusCode, response.body).toBe(200);
    const manifest = response.json();
    expect(manifest).toMatchObject({ version: 3, mode: "replacement", identityPolicy: "remap" });
    expect(manifest.domains.habitatSettings.disposition).toBe("replace");
    expect(manifest.domains.templates.disposition).toBe("replace");
    expect(manifest.domains.templates.data.length).toBeGreaterThan(0);
    for (const omitted of ["missions", "tasks", "subtasks", "dependencies", "comments", "columns"]) {
      expect(manifest.domains).not.toHaveProperty(omitted);
    }

    const targetId = createTarget("Templates partial target");
    const imported = await replaceHabitat(targetId, manifest);
    expect(imported.statusCode, imported.body).toBe(201);
    expect(templateRepo.getTemplatesByHabitatId(targetId).map((template) => template.name)).toContain(
      "Round-trip template",
    );
    expect(missionRepo.getMissionsByHabitatId(targetId).missions.map((mission) => mission.title)).toContain(
      "Old Target Mission",
    );
  });

  it("batches Task subtask and comment reads for served v3 export", async () => {
    const { habitatId } = seedPopulatedHabitat();
    const sqlite = (getDb() as unknown as { $client: import("better-sqlite3").Database }).$client;
    const prepare = vi.spyOn(sqlite, "prepare");
    try {
      const response = await getExport(habitatId, "?format=v3&mode=replacement");
      expect(response.statusCode, response.body).toBe(200);
      const queries = prepare.mock.calls.map(([sql]) => sql);
      expect(queries.filter((sql) => sql.includes('from "task_comments"'))).toHaveLength(1);
      expect(queries.filter((sql) => sql.includes('from "task_subtasks"'))).toHaveLength(1);
    } finally {
      prepare.mockRestore();
    }
  });

  it("round-trips every portable domain and exact comment ownership through replacement", async () => {
    const source = seedPopulatedHabitat();
    const targetId = createTarget();
    const exportResponse = await getExport(source.habitatId, "?format=v3&mode=replacement");
    expect(exportResponse.statusCode, exportResponse.body).toBe(200);
    const manifest = exportResponse.json();
    expect(manifest).toMatchObject({ version: 3, mode: "replacement", identityPolicy: "remap" });
    for (const domain of [
      "habitatSettings",
      "columns",
      "missions",
      "tasks",
      "subtasks",
      "dependencies",
      "comments",
      "templates",
    ]) {
      expect(manifest.domains[domain].disposition).toBe("replace");
    }
    expect(manifest.domains.subtasks.data).toHaveLength(1);
    expect(manifest.domains.dependencies.data).toHaveLength(1);
    expect(manifest.domains.comments.data).toHaveLength(4);
    const sameMissionComment = manifest.domains.comments.data.find(
      (comment: { content: string }) => comment.content === "same-mission-comment",
    );
    const missionComment = manifest.domains.comments.data.find(
      (comment: { content: string }) => comment.content === "mission-parent-comment",
    );
    expect(sameMissionComment.taskSourceId).toBe(source.sameMissionIntendedId);
    expect(missionComment.parentRef).toEqual({ kind: "mission", sourceId: source.alphaId });

    const importResponse = await replaceHabitat(targetId, manifest);
    expect(importResponse.statusCode, importResponse.body).toBe(201);
    expect(importResponse.json()).toMatchObject({ outcome: "published", habitatId: targetId });
    const importedMissions = missionRepo.getMissionsByHabitatId(targetId).missions;
    const alpha = importedMissions.find((mission) => mission.title === "Mission Alpha")!;
    const beta = importedMissions.find((mission) => mission.title === "Mission Beta")!;
    expect(dependencyRepo.getMissionDependencies(alpha.id).dependsOn.map((mission) => mission.missionId)).toContain(beta.id);
    const alphaTasks = taskRepo.getTasksByMissionId(alpha.id);
    const sameMissionIntended = alphaTasks.find((task) => task.description === "same-mission-intended")!;
    const sameMissionSibling = alphaTasks.find((task) => task.description === "same-mission-sibling")!;
    const otherMissionIntended = taskRepo
      .getTasksByMissionId(beta.id)
      .find((task) => task.description === "other-mission-intended")!;
    expect(subtaskRepo.getSubtasksByTaskId(sameMissionIntended.id).map((subtask) => subtask.title)).toEqual(["Checklist item"]);
    expect(dependencyRepo.getTaskDependencies(sameMissionSibling.id).dependsOn.map((task) => task.taskId)).toContain(sameMissionIntended.id);

    const readTaskComments = async (taskId: string) => {
      const response = await app.inject({
        method: "GET",
        url: `/api/tasks/${taskId}/comments`,
        headers: authHeader,
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().comments.map((comment: { content: string }) => comment.content);
    };
    expect(await readTaskComments(sameMissionIntended.id)).toEqual(["same-mission-comment"]);
    expect(await readTaskComments(sameMissionSibling.id)).toEqual([]);
    expect(await readTaskComments(otherMissionIntended.id)).toEqual(["other-mission-comment"]);

    const missionCommentsResponse = await app.inject({
      method: "GET",
      url: `/api/missions/${alpha.id}/comments`,
      headers: authHeader,
    });
    expect(missionCommentsResponse.statusCode, missionCommentsResponse.body).toBe(200);
    const missionComments = missionCommentsResponse.json().comments;
    expect(missionComments.map((comment: { content: string }) => comment.content).toSorted()).toEqual([
      "mission-child-comment",
      "mission-parent-comment",
    ]);
    const parent = missionComments.find((comment: { content: string }) => comment.content === "mission-parent-comment");
    const child = missionComments.find((comment: { content: string }) => comment.content === "mission-child-comment");
    expect(child.parentId).toBe(parent.id);
    const otherMissionComments = await app.inject({
      method: "GET",
      url: `/api/missions/${beta.id}/comments`,
      headers: authHeader,
    });
    expect(otherMissionComments.json().comments).toEqual([]);
  });

  it("rejects a new-import v3 artifact on replacement without changing stored rows", async () => {
    const source = seedPopulatedHabitat();
    const targetId = createTarget();
    const before = {
      habitats: getDb().select().from(habitats).all().length,
      missions: getDb().select().from(missions).all().length,
      tasks: getDb().select().from(tasks).all().length,
      target: habitatRepo.getHabitatById(targetId)!,
    };
    const response = await replaceHabitat(targetId, exportHabitatManifest(source.habitatId));
    expect(response.statusCode, response.body).toBe(400);
    expect(response.body).toContain("does not match the route's declared mode");
    expect(getDb().select().from(habitats).all()).toHaveLength(before.habitats);
    expect(getDb().select().from(missions).all()).toHaveLength(before.missions);
    expect(getDb().select().from(tasks).all()).toHaveLength(before.tasks);
    expect(habitatRepo.getHabitatById(targetId)).toMatchObject({
      name: before.target.name,
      updatedAt: before.target.updatedAt,
    });
  });
});

describe("served native v3 template transfer", () => {
  it.each(["/api", "/api/v1"])("validates authored definitions and partial updates before writing on %s", async (prefix) => {
    const { habitatId } = seedPopulatedHabitat();
    const create = (payload: Record<string, unknown>) => app.inject({
      method: "POST", url: `${prefix}/habitats/${habitatId}/templates`, headers: authHeader, payload,
    });
    const workflowTemplate = {
      gates: [{ upstreamTaskKey: "a", downstreamTaskKey: "b", gateType: "on_complete" }],
    };
    const first = { key: "a", title: "A" };
    const definition = { name: "Authored", titlePattern: "Work", workflowTemplate };
    const before = templateRepo.getTemplatesByHabitatId(habitatId);
    const invalid = await create({ ...definition, tasksTemplate: [first] });
    expect(invalid.statusCode).toBe(422);
    expect(invalid.json().code).toBe("INVALID_TEMPLATE_DEFINITION");
    expect(templateRepo.getTemplatesByHabitatId(habitatId)).toEqual(before);

    const created = await create({ ...definition, tasksTemplate: [first, { key: "b", title: "B" }] });
    expect(created.statusCode, created.body).toBe(201);
    const saved = created.json().template;
    const patch = (payload: Record<string, unknown>) => app.inject({
      method: "PATCH", url: `${prefix}/templates/${saved.id}`, headers: authHeader, payload,
    });
    expect((await patch({ tasksTemplate: [first] })).statusCode).toBe(422);
    expect((await patch({ workflowTemplate: { gates: [], joinSpecs: { missing: { mode: "all_of" } } } })).statusCode).toBe(422);
    expect(templateRepo.getTemplateById(saved.id)).toEqual(saved);
    const cleared = await patch({ tasksTemplate: [first], workflowTemplate: null });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json().template).toMatchObject({ tasksTemplate: [first], workflowTemplate: null });
    expect((await getExport(habitatId, "?format=v3&mode=replacement")).statusCode).toBe(200);
  });

  it("reports an invalid stored template only when the v3 export selects it", async () => {
    const { habitatId } = seedPopulatedHabitat();
    const invalid = templateRepo.createTemplate({
      habitatId, name: "Broken", titlePattern: "Broken", createdBy: adminId,
      tasksTemplate: [{ title: "Prepare", key: "prepare" }],
      workflowTemplate: { gates: [], joinSpecs: { missing: { mode: "all_of" } } },
    });
    const selected = await getExport(habitatId, "?format=v3&mode=replacement");
    expect(selected.statusCode).toBe(422);
    expect(selected.json()).toMatchObject({ code: "INVALID_TEMPLATE_DEFINITION" });
    expect(selected.body).toContain(invalid.id);
    const skipped = await getExport(habitatId, "?format=v3&mode=replacement&include=columns,missions");
    expect(skipped.statusCode).toBe(200);
    expect(skipped.json().domains).not.toHaveProperty("templates");
  });

  it("applies restored Task lists and Workflows with requirements and destination Task references", async () => {
    const { habitatId } = seedPopulatedHabitat();
    const targetId = createTarget();
    const taskList = templateRepo.createTemplate({
      habitatId,
      name: "Task-only template",
      titlePattern: "Original Task-only title",
      requiredDomain: "frontend",
      requiredCapabilities: ["review"],
      tasksTemplate: [{ title: "Plain Task", requiredDomain: "backend", requiredCapabilities: ["test"] }],
      createdBy: adminId,
    });
    const { agent } = createAgent({ name: "Recovery specialist", type: "codex", domain: "backend" });
    const withWorkflow = templateRepo.createTemplate({
      habitatId,
      name: "Workflow template",
      titlePattern: "Original Workflow title",
      descriptionPattern: "Workflow description",
      requiredDomain: "backend",
      requiredCapabilities: ["review", "test"],
      tasksTemplate: [
        { key: "prepare", title: "Prepare {{item}} {{toString}}", requiredDomain: "frontend", requiredCapabilities: ["build"] },
        { title: "Review {{item}}", order: 4, estimatedMinutes: 30, requiredDomain: "backend", requiredCapabilities: ["review"] },
      ],
      workflowTemplate: {
        variables: [{ key: "item", description: "Item under review", required: true }],
        gates: [{
          upstreamTaskKey: "prepare",
          downstreamTaskKey: "task_2",
          gateType: "on_signal",
          matchConfig: { signalType: "finding", subjectContains: "{{item}} is ready" },
          condition: { type: "always" },
        }],
        joinSpecs: { task_2: { mode: "all_of" } },
        failureHandler: {
          recoveryTaskTemplate: { title: "Recover {{item}}" },
          agentSelector: { assignedAgentId: agent.id },
        },
      },
      createdBy: adminId,
    });

    const exported = await getExport(habitatId, "?format=v3&mode=replacement");
    expect(exported.statusCode, exported.body).toBe(200);
    const manifest: HabitatImportManifest = exported.json();
    for (const template of [taskList, withWorkflow]) {
      const portable = manifest.domains.templates!.data!.find((entry) => entry.sourceId === template.id);
      expect.soft(portable?.content).toMatchObject({
        tasksTemplate: template.tasksTemplate,
        requiredDomain: template.requiredDomain,
        requiredCapabilities: template.requiredCapabilities,
      });
      if (template.workflowTemplate) {
        expect.soft(portable?.content).toHaveProperty("workflowTemplate", template.workflowTemplate);
      }
    }

    const imported = await replaceHabitat(targetId, manifest);
    expect(imported.statusCode, imported.body).toBe(201);
    expect(imported.json()).toMatchObject({ outcome: "published", habitatId: targetId });
    const contextMission = missionRepo.getMissionsByHabitatId(targetId).missions[0]!;
    const restored = templateRepo.getTemplatesByHabitatId(targetId);
    const actualTaskList = restored.find((template) => template.name === taskList.name)!;
    const actualWithWorkflow = restored.find((template) => template.name === withWorkflow.name)!;
    for (const [actual, original] of [[actualTaskList, taskList], [actualWithWorkflow, withWorkflow]] as const) {
      expect(actual.id).not.toBe(original.id);
      expect.soft(actual).toMatchObject({
        habitatId: targetId,
        requiredDomain: original.requiredDomain,
        requiredCapabilities: original.requiredCapabilities,
      });
    }

    const apply = (templateId: string, payload: Record<string, unknown> = {}) => app.inject({
      method: "POST",
      url: `/api/missions/${contextMission.id}/apply-template/${templateId}`,
      headers: authHeader,
      payload,
    });
    const plain = await apply(actualTaskList.id);
    expect(plain.statusCode, plain.body).toBe(201);
    expect.soft(plain.json()).toMatchObject({
      mission: { title: taskList.name },
      tasks: [{ title: "Plain Task", requiredDomain: "backend", requiredCapabilities: ["test"] }],
      workflow: null,
    });

    const missingVariable = await apply(actualWithWorkflow.id);
    expect.soft(missingVariable.statusCode, missingVariable.body).toBe(422);
    const applied = await apply(actualWithWorkflow.id, { variables: { item: "release" } });
    expect(applied.statusCode, applied.body).toBe(201);
    const result = applied.json();
    expect(result).toMatchObject({
      mission: { habitatId: targetId, title: withWorkflow.name, description: withWorkflow.descriptionPattern },
      tasks: [
        { title: "Prepare release {{toString}}", requiredDomain: "frontend", requiredCapabilities: ["build"] },
        { title: "Review release", order: 4, estimatedMinutes: 30, requiredDomain: "backend", requiredCapabilities: ["review"] },
      ],
      workflow: {
        missionId: result.mission.id,
        habitatId: targetId,
        resolvedVariables: { item: "release" },
        failureHandler: {
          recoveryTaskTemplate: { title: "Recover release" },
          agentSelector: { assignedAgentId: agent.id },
        },
      },
    });
    const [upstream, downstream] = result.tasks;
    expect(result.workflow.joinSpecs).toEqual({ [downstream.id]: { mode: "all_of" } });
    expect(getDb().select().from(taskWorkflowGates).where(eq(taskWorkflowGates.workflowId, result.workflow.id)).all())
      .toMatchObject([{
        missionId: result.mission.id,
        habitatId: targetId,
        upstreamTaskId: upstream.id,
        downstreamTaskId: downstream.id,
        gateType: "on_signal",
        matchConfig: { signalType: "finding", subjectContains: "release is ready" },
        condition: { type: "always" },
      }]);
    expect(areAllWorkflowGatesSatisfied(upstream.id)).toBe(true);
    expect(areAllWorkflowGatesSatisfied(downstream.id)).toBe(false);

    const retry = await replaceHabitat(targetId, manifest);
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toMatchObject({ outcome: "already_exists" });
    const changed = structuredClone(manifest);
    const changedEntry = changed.domains.templates!.data!.find((entry) => entry.sourceId === taskList.id)!;
    changedEntry.content.tasksTemplate![0].title = "Different Task under the same manifest ID";
    const mismatch = await replaceHabitat(targetId, changed);
    expect(mismatch.statusCode, mismatch.body).toBe(409);
    expect(mismatch.body).toContain("V3_IMPORT_ATTEMPT_CONFLICT");
    expect(templateRepo.getTemplateById(actualTaskList.id)?.tasksTemplate).toEqual(taskList.tasksTemplate);
  });

  it.each([
    ["requirements", { requiredDomain: 42, requiredCapabilities: [9] },
      ["requiredDomain", "requiredCapabilities.0"]],
    ["numbers", { tasksTemplate: [{ title: "Task", estimatedMinutes: -30, order: 1.5 }] },
      ["tasksTemplate.0.estimatedMinutes", "tasksTemplate.0.order"]],
    ["reserved keys", {
      tasksTemplate: [{ title: "Task", key: "constructor" }],
      workflowTemplate: { gates: [], variables: [{ key: "toString", description: "Variable" }] },
    }, ["tasksTemplate.0.key", "workflowTemplate.variables.0.key"]],
  ] as const)("rejects invalid template %s before replacing the destination", async (_, content, fields) => {
    const { habitatId } = seedPopulatedHabitat();
    const targetId = createTarget();
    const exported = await getExport(habitatId, "?format=v3&mode=replacement");
    expect(exported.statusCode).toBe(200);
    const manifest = exported.json();
    Object.assign(manifest.domains.templates.data[0].content, content);
    const before = getDb().select().from(columns).all();
    const response = await replaceHabitat(targetId, manifest);
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toMatchObject({
      outcome: "rejected_preflight",
      errors: expect.arrayContaining(fields.map(field =>
        expect.objectContaining({ field: `templates.0.content.${field}` }))),
    });
    expect(getDb().select().from(columns).all()).toEqual(before);
  });

  it("rejects a template's invalid Task list and Workflow reference before destination writes", async () => {
    const { habitatId } = seedPopulatedHabitat();
    const targetId = createTarget();
    for (const name of ["Another template", "Cyclic template", "Duplicate Task keys"]) {
      templateRepo.createTemplate({ habitatId, name, titlePattern: name, createdBy: adminId });
    }
    const exported = await getExport(habitatId, "?format=v3&mode=replacement");
    expect(exported.statusCode, exported.body).toBe(200);
    const manifest = exported.json();
    const [invalidTask, invalidWorkflow, cyclicWorkflow, duplicateKeys] = manifest.domains.templates.data;
    invalidTask.content.tasksTemplate = [{ title: "Invalid Task", requiredCapabilities: [9] }];
    invalidWorkflow.content.tasksTemplate = [{ key: "present", title: "Present" }];
    invalidWorkflow.content.workflowTemplate = {
      gates: [{ upstreamTaskKey: "present", downstreamTaskKey: "missing", gateType: "on_complete" }],
      joinSpecs: { missing: { mode: "all_of" } },
    };
    cyclicWorkflow.content.tasksTemplate = [{ key: "a", title: "A" }, { key: "b", title: "B" }];
    cyclicWorkflow.content.workflowTemplate = {
      gates: [
        { upstreamTaskKey: "a", downstreamTaskKey: "b", gateType: "on_complete" },
        { upstreamTaskKey: "b", downstreamTaskKey: "a", gateType: "on_complete" },
      ],
    };
    duplicateKeys.content.tasksTemplate = [{ title: "A" }, { key: "task_1", title: "B" }];
    templateRepo.createTemplate({ habitatId: targetId, name: "Keep template", titlePattern: "Keep title", createdBy: adminId });
    const snapshot = () => ({
      habitats: getDb().select().from(habitats).all(),
      columns: getDb().select().from(columns).all(),
      missions: getDb().select().from(missions).all(),
      tasks: getDb().select().from(tasks).all(),
      templates: getDb().select().from(missionTemplates).all(),
    });
    const before = snapshot();

    const response = await replaceHabitat(targetId, manifest);
    expect(response.statusCode, response.body).toBe(422);
    expect(response.json()).toMatchObject({
      outcome: "rejected_preflight",
      errors: expect.arrayContaining([
        expect.objectContaining({ field: "templates.0.content.tasksTemplate.0.requiredCapabilities.0" }),
        expect.objectContaining({ field: "templates.1.content.workflowTemplate.gates.0.downstreamTaskKey" }),
        expect.objectContaining({ field: "templates.1.content.workflowTemplate.joinSpecs.missing" }),
        expect.objectContaining({ field: "templates.2.content.workflowTemplate.gates", message: "Workflow gates form a cycle" }),
        expect.objectContaining({ field: "templates.3.content.tasksTemplate.1.key" }),
      ]),
    });
    expect(snapshot()).toEqual(before);
    expect(getDb().select().from(importAttempts).where(eq(importAttempts.id, manifest.manifestId)).get()?.state)
      .toBe("rejected");
  });

  it("uses the existing template defaults for older v3 manifests and legacy v2", async () => {
    const { habitatId } = seedPopulatedHabitat();
    const targetId = createTarget();
    const template = templateRepo.createTemplate({
      habitatId,
      name: "Template with requirements",
      titlePattern: "Separate title pattern",
      requiredDomain: "backend",
      requiredCapabilities: ["test"],
      tasksTemplate: [{ title: "Task from current template" }],
      workflowTemplate: { gates: [] },
      createdBy: adminId,
    });

    const v3 = await getExport(habitatId, "?format=v3&mode=replacement&include=templates");
    expect(v3.statusCode, v3.body).toBe(200);
    const olderManifest: HabitatImportManifest = v3.json();
    for (const { content } of olderManifest.domains.templates!.data!) {
      delete content.tasksTemplate;
      delete content.workflowTemplate;
      delete content.requiredDomain;
      delete content.requiredCapabilities;
    }
    const olderImport = await replaceHabitat(targetId, olderManifest);
    expect(olderImport.statusCode, olderImport.body).toBe(201);
    expect(templateRepo.getTemplatesByHabitatId(targetId)).toContainEqual(expect.objectContaining({
      habitatId: targetId,
      name: template.name,
      titlePattern: template.name,
      requiredDomain: null,
      requiredCapabilities: [],
      tasksTemplate: [],
      workflowTemplate: null,
    }));

    const v2 = await getExport(habitatId, "?include=templates");
    expect(v2.statusCode, v2.body).toBe(200);
    const legacy = v2.json();
    expect(legacy.version).toBe(2);
    const legacyTemplate = legacy.habitat.templates.find(({ name }: { name: string }) => name === template.name);
    expect(legacyTemplate).toMatchObject({
      titlePattern: template.titlePattern,
      requiredDomain: template.requiredDomain,
      requiredCapabilities: template.requiredCapabilities,
    });
    expect(legacyTemplate).not.toHaveProperty("tasksTemplate");
    expect(legacyTemplate).not.toHaveProperty("workflowTemplate");
    const legacyImport = await app.inject({
      method: "POST",
      url: "/api/habitats/import",
      headers: authHeader,
      payload: legacy,
    });
    expect(legacyImport.statusCode, legacyImport.body).toBe(201);
    const legacyHabitatId = legacyImport.json().habitatId;
    expect(templateRepo.getTemplatesByHabitatId(legacyHabitatId)).toContainEqual(expect.objectContaining({
      habitatId: legacyHabitatId,
      name: template.name,
      requiredDomain: template.requiredDomain,
      requiredCapabilities: template.requiredCapabilities,
      tasksTemplate: [],
      workflowTemplate: null,
    }));
  });
});

describe("served Habitat replacement column policies", () => {
  it.each(["v3 replacement", "default v2"] as const)("round-trips explicit column policies through %s", async (format) => {
    const { habitat } = createHabitat({ name: "Column policy source", defaultColumns: true });
    const [todo, inProgress] = habitatRepo.getHabitatWithColumnsAndTasks(habitat.id)!.columns;
    getDb().update(columns).set({ autoAdvance: true, requiresClaim: true }).where(eq(columns.id, todo!.id)).run();
    getDb().update(columns).set({ autoAdvance: false, requiresClaim: false }).where(eq(columns.id, inProgress!.id)).run();
    const sourcePolicies = readColumnPolicies(habitat.id);
    expect(sourcePolicies.slice(0, 2)).toEqual([
      { name: "Todo", autoAdvance: true, requiresClaim: true },
      { name: "In Progress", autoAdvance: false, requiresClaim: false },
    ]);

    const replacement = format === "v3 replacement";
    const targetId = replacement ? createTarget() : null;
    if (targetId) expect(readColumnPolicies(targetId)).not.toEqual(sourcePolicies);
    const exported = await getExport(habitat.id, replacement ? "?format=v3&mode=replacement" : "");
    expect(exported.statusCode, exported.body).toBe(200);
    const artifact = exported.json();
    expect(artifact.version).toBe(replacement ? 3 : 2);
    const exportedColumns = replacement ? artifact.domains.columns.data : artifact.habitat.columns;
    expect.soft(exportedColumns).toMatchObject(sourcePolicies);

    const imported = targetId
      ? await replaceHabitat(targetId, artifact)
      : await app.inject({ method: "POST", url: "/api/habitats/import", headers: authHeader, payload: artifact });
    expect(imported.statusCode, imported.body).toBe(201);
    const receipt = imported.json();
    expect(receipt).toMatchObject({ outcome: "published", habitatId: targetId ?? expect.any(String) });
    expect(receipt.habitatId).not.toBe(habitat.id);
    expect(readColumnPolicies(receipt.habitatId)).toEqual(sourcePolicies);
  });

  it("uses the existing defaults for older v3 artifacts with omitted column policies", async () => {
    const { habitat } = createHabitat({ name: "Older v3 column policy source", defaultColumns: true });
    const exported = await getExport(habitat.id, "?format=v3&mode=replacement");
    expect(exported.statusCode, exported.body).toBe(200);
    const artifact = exported.json<HabitatImportManifest>();
    const oldColumns = artifact.domains.columns!.data;
    for (const column of oldColumns) {
      delete column.autoAdvance;
      delete column.requiresClaim;
    }

    const targetId = createTarget();
    const expected = oldColumns.map(({ name }) => ({ name, autoAdvance: false, requiresClaim: true }));
    expect(readColumnPolicies(targetId)).not.toEqual(expected);
    const imported = await replaceHabitat(targetId, artifact);
    expect(imported.statusCode, imported.body).toBe(201);
    expect(imported.json()).toMatchObject({ outcome: "published", habitatId: targetId });
    expect(readColumnPolicies(targetId)).toEqual(expected);
  });

  it.each([
    [1, "autoAdvance", "false"],
    [1, "requiresClaim", 0],
    [2, "autoAdvance", null],
    [2, "requiresClaim", "false"],
  ] as const)("rejects malformed v%i %s before reserving an import", async (version, field, value) => {
    const { habitat } = createHabitat({ name: "Legacy policy source", defaultColumns: true });
    const exported = await getExport(habitat.id, "");
    expect(exported.statusCode).toBe(200);
    const { exportedAt, habitat: data } = exported.json();
    data.columns[0][field] = value;
    const payload = version === 1 ? { version, exportedAt, board: data } : { version, exportedAt, habitat: data };
    const targetId = createTarget();
    const state = () => ({
      habitats: getDb().select().from(habitats).all(),
      columns: getDb().select().from(columns).all(),
      attempts: getDb().select().from(importAttempts).all(),
    });
    const before = state();
    for (const url of ["/api/habitats/import", `/api/v1/habitats/${targetId}/import`]) {
      const response = await app.inject({ method: "POST", url, headers: authHeader, payload });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({
        code: "INVALID_LEGACY_COLUMN_POLICY",
        error: `columns[0].${field} must be a boolean when present`,
      });
      expect(state()).toEqual(before);
    }
  });

  it.each(["false", 0, null])("rejects malformed column policies (%j) before replacing destination rows", async (value) => {
    const { habitat } = createHabitat({ name: "Malformed policy source", defaultColumns: true });
    const exported = await getExport(habitat.id, "?format=v3&mode=replacement");
    expect(exported.statusCode, exported.body).toBe(200);
    const artifact = exported.json();
    Object.assign(artifact.domains.columns.data[0], { autoAdvance: value, requiresClaim: value });

    const targetId = createTarget();
    const readTarget = () => ({
      habitat: habitatRepo.getHabitatWithColumnsAndTasks(targetId),
      missions: getDb().select().from(missions).where(eq(missions.habitatId, targetId)).all(),
      tasks: getDb().select().from(tasks).all(),
    });
    const before = readTarget();
    const rejected = await replaceHabitat(targetId, artifact);
    expect.soft(rejected.statusCode, rejected.body).toBe(422);
    expect.soft(readTarget()).toEqual(before);
    expect(rejected.json()).toMatchObject({
      outcome: "rejected_preflight",
      importAttemptId: artifact.manifestId,
      errors: [
        { field: "columns.0.autoAdvance", code: "invalid_auto_advance" },
        { field: "columns.0.requiresClaim", code: "invalid_requires_claim" },
      ],
    });
    expect(getDb().select().from(importAttempts).where(eq(importAttempts.id, artifact.manifestId)).get()?.state)
      .toBe("rejected");
  });
});

describe("native v3 comment disposition safety", () => {
  it("carries comments with Missions and replaces the target comments coherently", async () => {
    const source = seedPopulatedHabitat("Missions-only source");
    const targetId = createTarget("Missions-only target");
    const oldMission = missionRepo.getMissionsByHabitatId(targetId).missions[0]!;
    const oldTask = taskRepo.getTasksByMissionId(oldMission.id)[0]!;
    commentRepo.createComment({
      taskId: oldTask.id,
      content: "target-task-comment",
      authorType: "human",
      authorId: adminId,
    });
    missionCommentRepo.createComment({
      missionId: oldMission.id,
      content: "target-mission-comment",
      authorType: "human",
      authorId: adminId,
    });

    const missionsOnly = await getExport(source.habitatId, "?format=v3&mode=replacement&include=missions");
    expect(missionsOnly.statusCode, missionsOnly.body).toBe(400);
    expect(missionsOnly.body).toContain("requires include=columns");

    const exported = await getExport(
      source.habitatId,
      "?format=v3&mode=replacement&include=columns,missions",
    );
    expect(exported.statusCode, exported.body).toBe(200);
    expect(exported.json().domains.comments.data).toHaveLength(4);
    const response = await replaceHabitat(targetId, exported.json());
    expect(response.statusCode, response.body).toBe(201);
    expect(commentRepo.getCommentsByTaskId(oldTask.id).comments).toEqual([]);
    expect(missionCommentRepo.getCommentsByMissionId(oldMission.id).comments).toEqual([]);

    const alpha = missionRepo
      .getMissionsByHabitatId(targetId)
      .missions.find((mission) => mission.title === "Mission Alpha")!;
    const intendedTask = taskRepo
      .getTasksByMissionId(alpha.id)
      .find((task) => task.description === "same-mission-intended")!;
    expect(commentRepo.getCommentsByTaskId(intendedTask.id).comments.map((comment) => comment.content)).toEqual([
      "same-mission-comment",
    ]);
    expect(missionCommentRepo.getCommentsByMissionId(alpha.id).comments.map((comment) => comment.content).toSorted()).toEqual([
      "mission-child-comment",
      "mission-parent-comment",
    ]);
  });

  it("clears both comment stores on native comments reset while preserving Tasks", async () => {
    const source = seedPopulatedHabitat("Comment reset source");
    const targetId = createTarget("Comment reset target");
    const oldMission = missionRepo.getMissionsByHabitatId(targetId).missions[0]!;
    const oldTask = taskRepo.getTasksByMissionId(oldMission.id)[0]!;
    commentRepo.createComment({
      taskId: oldTask.id,
      content: "reset-task-comment",
      authorType: "human",
      authorId: adminId,
    });
    missionCommentRepo.createComment({
      missionId: oldMission.id,
      content: "reset-mission-comment",
      authorType: "human",
      authorId: adminId,
    });

    const exported = await getExport(source.habitatId, "?format=v3&mode=replacement");
    expect(exported.statusCode, exported.body).toBe(200);
    const manifest = exported.json();
    manifest.manifestId = `${manifest.manifestId}:comments-reset`;
    manifest.domains = {
      habitatSettings: manifest.domains.habitatSettings,
      comments: { disposition: "reset", data: [] },
    };
    const response = await replaceHabitat(targetId, manifest);
    expect(response.statusCode, response.body).toBe(201);
    expect(taskRepo.getTaskById(oldTask.id)).not.toBeNull();
    expect(commentRepo.getCommentsByTaskId(oldTask.id).comments).toEqual([]);
    expect(missionCommentRepo.getCommentsByMissionId(oldMission.id).comments).toEqual([]);
  });
  it("treats the explicit Task parent as authoritative over the legacy reference", async () => {
    const source = seedPopulatedHabitat("Explicit parent source");
    const targetId = createTarget("Explicit parent target");
    const exported = await getExport(source.habitatId, "?format=v3&mode=replacement");
    expect(exported.statusCode, exported.body).toBe(200);
    const manifest = exported.json();
    const comment = manifest.domains.comments.data.find(
      (entry: { content: string }) => entry.content === "same-mission-comment",
    );
    comment.taskSourceId = source.sameMissionSiblingId;
    const response = await replaceHabitat(targetId, manifest);
    expect(response.statusCode, response.body).toBe(201);

    const alpha = missionRepo
      .getMissionsByHabitatId(targetId)
      .missions.find((mission) => mission.title === "Mission Alpha")!;
    const alphaTasks = taskRepo.getTasksByMissionId(alpha.id);
    const intended = alphaTasks.find((task) => task.description === "same-mission-intended")!;
    const sibling = alphaTasks.find((task) => task.description === "same-mission-sibling")!;
    expect(commentRepo.getCommentsByTaskId(intended.id).comments.map((entry) => entry.content)).toEqual([
      "same-mission-comment",
    ]);
    expect(commentRepo.getCommentsByTaskId(sibling.id).comments).toEqual([]);
  });

  it("rejects cross-domain parent IDs during preflight without writes", async () => {
    const source = seedPopulatedHabitat("Cross-domain parent source");
    const exported = await getExport(source.habitatId, "?format=v3&mode=replacement");
    expect(exported.statusCode, exported.body).toBe(200);

    for (const testCase of [
      { content: "same-mission-comment", parentId: source.alphaId, error: "unresolved_task_source_id" },
      { content: "mission-parent-comment", parentId: source.otherMissionIntendedId, error: "unresolved_mission_source_id" },
    ]) {
      const targetId = createTarget(`Cross-domain target ${testCase.error}`);
      const before = {
        habitats: getDb().select().from(habitats).all().length,
        missions: getDb().select().from(missions).all().length,
        tasks: getDb().select().from(tasks).all().length,
      };
      const manifest = structuredClone(exported.json());
      manifest.manifestId = `${manifest.manifestId}:${testCase.error}`;
      const comment = manifest.domains.comments.data.find(
        (entry: { content: string }) => entry.content === testCase.content,
      );
      comment.parentRef.sourceId = testCase.parentId;
      const response = await replaceHabitat(targetId, manifest);
      expect(response.statusCode, response.body).toBe(422);
      expect(response.body).toContain(testCase.error);
      expect(getDb().select().from(habitats).all()).toHaveLength(before.habitats);
      expect(getDb().select().from(missions).all()).toHaveLength(before.missions);
      expect(getDb().select().from(tasks).all()).toHaveLength(before.tasks);
    }
  });
});


describe("legacy Habitat export/import compatibility controls", () => {
  it("keeps the v2 replacement guards, typed ambiguity refusal, and settings-only outcome", async () => {
    const source = seedPopulatedHabitat();
    const targetId = createTarget();
    const columnsOnly = await getExport(source.habitatId, "?include=columns");
    expect(columnsOnly.statusCode).toBe(200);
    const columnsReplacement = await replaceHabitat(targetId, columnsOnly.json());
    expect(columnsReplacement.statusCode, columnsReplacement.body).toBe(422);
    expect(columnsReplacement.body).toContain("missions");

    const populated = await getExport(source.habitatId);
    expect(populated.statusCode).toBe(200);
    const legacyGuardPayload = structuredClone(populated.json());
    legacyGuardPayload.habitat.comments = [];
    const populatedReplacement = await replaceHabitat(targetId, legacyGuardPayload);
    expect(populatedReplacement.statusCode, populatedReplacement.body).toBe(422);
    expect(populatedReplacement.body).toContain("subtasks");
    expect(populatedReplacement.body).toContain("dependencies");

    const attemptsBeforeAmbiguous = getDb().select().from(importAttempts).all().length;
    const ambiguousImport = await app.inject({
      method: "POST",
      url: "/api/habitats/import",
      headers: authHeader,
      payload: populated.json(),
    });
    expect(ambiguousImport.statusCode, ambiguousImport.body).toBe(400);
    expect(ambiguousImport.json().code).toBe("AMBIGUOUS_LEGACY_TITLE");
    expect(getDb().select().from(importAttempts).all()).toHaveLength(attemptsBeforeAmbiguous);

    const oldMission = missionRepo.getMissionsByHabitatId(targetId).missions[0]!;
    const oldTask = taskRepo.getTasksByMissionId(oldMission.id)[0]!;
    commentRepo.createComment({
      taskId: oldTask.id,
      content: "legacy-task-comment-preserved",
      authorType: "human",
      authorId: adminId,
    });
    missionCommentRepo.createComment({
      missionId: oldMission.id,
      content: "legacy-mission-comment-preserved",
      authorType: "human",
      authorId: adminId,
    });
    const settingsOnly = await replaceHabitat(targetId, {
      version: 2,
      exportedAt: "2026-11-28T12:00:00.000Z",
      habitat: {
        name: "Settings-only replacement",
        description: "legacy control",
        columns: [],
        missions: [],
        comments: [],
        templates: [],
        webhooks: [],
      },
    });
    expect(settingsOnly.statusCode, settingsOnly.body).toBe(201);
    expect(habitatRepo.getHabitatById(targetId)!.name).toBe("Settings-only replacement");
    expect(missionRepo.getMissionsByHabitatId(targetId).missions.map((mission) => mission.title)).toContain("Old Target Mission");
    expect(commentRepo.getCommentsByTaskId(oldTask.id).comments.map((comment) => comment.content)).toEqual([
      "legacy-task-comment-preserved",
    ]);
    expect(missionCommentRepo.getCommentsByMissionId(oldMission.id).comments.map((comment) => comment.content)).toEqual([
      "legacy-mission-comment-preserved",
    ]);
  });

  it("keeps an older unambiguous v2 export importable", async () => {
    const { habitat } = createHabitat({ name: "Older v2", defaultColumns: true });
    const column = habitatRepo.getHabitatWithColumnsAndTasks(habitat.id)!.columns[0]!;
    const mission = missionRepo.createMission({
      habitatId: habitat.id,
      columnId: column.id,
      title: "Unique Mission",
      createdBy: adminId,
    });
    const task = taskRepo.createTask({ missionId: mission.id, title: "Unique Review", createdBy: adminId });
    commentRepo.createComment({ taskId: task.id, content: "unique-comment", authorType: "human", authorId: adminId });
    const exported = await getExport(habitat.id);
    expect(exported.statusCode).toBe(200);
    const imported = await app.inject({
      method: "POST",
      url: "/api/habitats/import",
      headers: authHeader,
      payload: exported.json(),
    });
    expect(imported.statusCode, imported.body).toBe(201);
    expect(imported.json()).toMatchObject({ outcome: "published", importedCounts: { comments: 1 } });
    const importedMission = missionRepo.getMissionsByHabitatId(imported.json().habitatId).missions[0]!;
    const importedTask = taskRepo.getTasksByMissionId(importedMission.id)[0]!;
    expect(
      getDb().select().from(missionComments).where(eq(missionComments.missionId, importedMission.id)).all()
        .map((comment) => comment.content),
    ).toEqual(["unique-comment"]);
    expect(getDb().select().from(taskComments).where(eq(taskComments.taskId, importedTask.id)).all()).toEqual([]);
  });
});
