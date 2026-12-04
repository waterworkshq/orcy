/**
 * T9A Milestone 1 Phase 2 — `publishTemplateAggregateWithClient` focused tests.
 *
 * Proves the four Phase-2 guarantees:
 *  (a) HAPPY PATH — publishes the COMPLETE aggregate (Mission + N Tasks +
 *      optional Workflow + gates + usage mutation) atomically; each Task
 *      carries `creationIntegrity: POST_CUTOVER`, a `created` event, and a
 *      committed envelope; the participant seam fires once with the full ctx.
 *  (b) ATOMICITY MATRIX — failure injected at EACH step rolls back the WHOLE
 *      aggregate (zero orphan Mission / partial Workflow):
 *       - governance veto on Task #2 of 3 → NO Mission, NO Task #1, NO Task
 *         #3, NO Workflow, NO usage mutation.
 *       - participant throw → full rollback.
 *       - Mission-insert failure (duplicate ID) → nothing else commits.
 *       - Workflow-instantiation failure (duplicate ID) → Mission + Tasks
 *         roll back too.
 *  (c) PARTICIPANTS SEAM — a participant that writes a sentinel row commits
 *      with the aggregate AND rolls back with it.
 *  (d) LIVE — the publisher has been reached in production via every
 *      template-bearing origin (triage, scheduler templateId-path,
 *      routes/templates) since the Task-creation cutover (T11) landed in
 *      v0.32.0. Legacy `applyTemplate` paths remain byte-identical as
 *      outer dispatchers; this section still guards the
 *      template-aggregate publication contract.
 *
 * The atomicity matrix is the load-bearing proof: it establishes that the
 * aggregate publisher composes the kernel's per-Task publication primitive
 * (`publishTaskWithClient`) N times inside ONE caller-owned transaction such
 * that ANY failure at ANY step leaves ZERO partial state.
 */
import { describe, it, expect, beforeEach, afterEach, vi, onTestFinished } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, initTestDb } from "../db/index.js";
import {
  missions,
  tasks,
  taskEvents,
  workflows,
  taskWorkflowGates,
  taskCreationAttempts,
  taskCreationEnvelopes,
  missionEvents,
  columns as columnsTable,
  habitats,
  missionTemplates,
} from "../db/schema/index.js";
import * as habitatRepo from "../repositories/habitat.js";
import * as columnRepo from "../repositories/column.js";
import * as missionRepo from "../repositories/mission.js";
import * as taskCrudRepo from "../repositories/taskCrud.js";
import * as templateRepo from "../repositories/template.js";
import * as pluginManager from "../plugins/pluginManager.js";
import * as enrollmentRepo from "../repositories/pluginEnrollment.js";
import {
  prepareTemplateAggregate,
  type PrepareTemplateAggregateContext,
} from "../services/templateAggregatePreparation.js";
import {
  publishTemplateAggregateWithClient,
  type PublishTemplateAggregateInput,
  type PublishTemplateAggregateOutcome,
  type TemplateAggregateParticipantContext,
} from "../services/templateAggregatePublication.js";
import { TASK_CREATION_INTEGRITY_VERSION } from "../db/schema/taskPublication.js";
import type {
  AuditActorRef,
  AuditSource,
  TaskPriority,
  TaskTemplateEntry,
  WorkflowTemplateDefinition,
} from "@orcy/shared";

// --- Mocks: assert the publisher emits NO pre-commit effects (SSE/hooks). ---
const publishMock = vi.fn();
vi.mock("../sse/broadcaster.js", () => ({
  sseBroadcaster: { publish: (...args: unknown[]) => publishMock(...args) },
}));
vi.mock("../lib/logger.js", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("../services/pulseService.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/pulseService.js")>();
  return { ...actual, onPulseCreated: vi.fn() };
});
vi.mock("../services/tasks/task-lifecycle.js", () => ({ onTaskEvent: vi.fn() }));
vi.mock("../services/commentService.js", () => ({ onCommentCreated: vi.fn() }));

// --- Shared fixtures ---
let habitatId: string;
let columnId: string;

const SYSTEM_ACTOR: AuditActorRef = { type: "system", id: "system" };
const SYSTEM_SOURCE = "system" as AuditSource;

function makeCtx(actor: AuditActorRef = SYSTEM_ACTOR): PrepareTemplateAggregateContext {
  return { actor, auditSource: SYSTEM_SOURCE };
}

beforeEach(async () => {
  await initTestDb();
  pluginManager.resetPlugins();
  publishMock.mockClear();
  if (!process.env.ORCY_PLUGIN_QUARANTINE_THRESHOLD) {
    process.env.ORCY_PLUGIN_QUARANTINE_THRESHOLD = "1000";
  }
  const db = getDb();
  db.delete(taskWorkflowGates).run();
  db.delete(workflows).run();
  db.delete(taskCreationEnvelopes).run();
  db.delete(taskEvents).run();
  db.delete(tasks).run();
  db.delete(missions).run();
  db.delete(columnsTable).run();
  db.delete(habitats).run();
  db.delete(missionTemplates).run();

  const habitat = habitatRepo.createHabitat({ name: "Aggregate Habitat" });
  habitatId = habitat.id;
  const column = columnRepo.createColumn({
    habitatId,
    name: "Backlog",
    order: 0,
    requiresClaim: false,
  });
  columnId = column.id;
});

afterEach(async () => {
  pluginManager.resetPlugins();
  closeDb();
  delete process.env.ORCY_PLUGIN_QUARANTINE_THRESHOLD;
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createTemplate(
  overrides: {
    tasksTemplate?: TaskTemplateEntry[];
    workflowTemplate?: WorkflowTemplateDefinition | null;
    titlePattern?: string;
    descriptionPattern?: string;
    priority?: TaskPriority;
    labels?: string[];
  } = {},
) {
  return templateRepo.createTemplate({
    habitatId,
    name: "Aggregate Test Template",
    titlePattern: overrides.titlePattern ?? "Sprint Task",
    descriptionPattern: overrides.descriptionPattern ?? "## Goal\nComplete the work",
    priority: overrides.priority ?? ("high" as TaskPriority),
    labels: overrides.labels ?? ["sprint", "backend"],
    requiredDomain: "backend",
    requiredCapabilities: ["typescript"],
    tasksTemplate: overrides.tasksTemplate ?? [
      { title: "Setup", description: "Initialize", priority: "high" as TaskPriority, order: 0 },
      { title: "Implementation", priority: "medium" as TaskPriority, order: 1 },
      {
        title: "Testing",
        description: "Write tests",
        priority: "medium" as TaskPriority,
        order: 2,
      },
    ],
    workflowTemplate: overrides.workflowTemplate ?? null,
    createdBy: "system",
  });
}

/**
 * Seeds a `task_creation_attempts` row at `pending` for one prepared Task.
 * Mirrors the coordinator test's `seedAttempt` helper. The aggregate publisher
 * takes one attemptId per prepared Task; the caller (a real origin adapter)
 * would reserve these via `reserveAttemptWithClient`. Tests seed directly to
 * keep the fixture focused on the publication atomicity (not the reservation
 * protocol, which is exercised by its own suite).
 */
function seedAttempt(id: string, scopeId: string): void {
  getDb()
    .insert(taskCreationAttempts)
    .values({
      id,
      source: "test",
      sourceScopeKind: "template_aggregate",
      sourceScopeId: scopeId,
      attemptKey: `key-${id}`,
      requestFingerprint: `fp-${id}`,
      publicationKind: "create",
      actorType: "system",
      actorId: "system",
      habitatId,
      state: "pending",
    })
    .run();
}

/** Seeds one pending attempt per prepared Task; returns the attemptIds. */
function seedAttemptsForAggregate(
  prepared: Extract<
    ReturnType<typeof prepareTemplateAggregate>,
    { outcome: "prepared" }
  >["aggregate"],
  scopeId: string,
): string[] {
  const attemptIds: string[] = [];
  for (let i = 0; i < prepared.tasks.length; i++) {
    const id = `attempt-${scopeId}-${i}`;
    seedAttempt(id, scopeId);
    attemptIds.push(id);
  }
  return attemptIds;
}

/** Write + load a temp plugin; returns the tmp dir for cleanup. */
async function writePlugin(name: string, moduleBody: string): Promise<string> {
  const tmpDir = await mkdtemp(join(tmpdir(), `test-t9a-${name}-`));
  onTestFinished(() => rm(tmpDir, { recursive: true, force: true }));
  await writeFile(`${tmpDir}/${name}.mjs`, `export default ${moduleBody};`);
  pluginManager.setPluginDirectory(tmpDir);
  await pluginManager.loadPlugins();
  return tmpDir;
}

function enrollInterceptor(hId: string, pluginId: string, contributionId: string): void {
  enrollmentRepo.create({
    habitatId: hId,
    pluginId,
    contributionId,
    contributionKind: "lifecycleInterceptor",
    enrolledBy: "test",
    enabled: 1,
  });
  pluginManager.invalidateEnrollmentCache(hId);
}

/** Builds + prepares a representative 3-Task aggregate with a 2-gate workflow. */
function prepareRepresentativeAggregate(template: ReturnType<typeof createTemplate>) {
  const result = prepareTemplateAggregate(template.id, habitatId, undefined, makeCtx());
  expect(result.outcome).toBe("prepared");
  if (result.outcome !== "prepared") throw new Error("prep failed");
  return result.aggregate;
}

/** Count helper for atomicity assertions. */
function countRows() {
  const db = getDb();
  return {
    missions: db
      .select({ count: sql<number>`COUNT(*)` })
      .from(missions)
      .get()!.count,
    tasks: db
      .select({ count: sql<number>`COUNT(*)` })
      .from(tasks)
      .get()!.count,
    events: db
      .select({ count: sql<number>`COUNT(*)` })
      .from(taskEvents)
      .get()!.count,
    workflows: db
      .select({ count: sql<number>`COUNT(*)` })
      .from(workflows)
      .get()!.count,
    gates: db
      .select({ count: sql<number>`COUNT(*)` })
      .from(taskWorkflowGates)
      .get()!.count,
    envelopes: db
      .select({ count: sql<number>`COUNT(*)` })
      .from(taskCreationEnvelopes)
      .get()!.count,
  };
}

function templateUsageCount(templateId: string): number {
  return templateRepo.getTemplateById(templateId)?.usageCount ?? 0;
}

// ===========================================================================
// 1. HAPPY PATH — full aggregate committed atomically.
// ===========================================================================

describe("publishTemplateAggregateWithClient — happy path", () => {
  it("publishes Mission + N Tasks + Workflow + gates + usage mutation atomically; participant fires", () => {
    const wfDef: WorkflowTemplateDefinition = {
      gates: [
        {
          upstreamTaskKey: "build",
          downstreamTaskKey: "test",
          gateType: "on_complete",
        },
        {
          upstreamTaskKey: "test",
          downstreamTaskKey: "deploy",
          gateType: "on_approve",
        },
      ],
    };
    const template = createTemplate({
      tasksTemplate: [
        { key: "build", title: "Build", order: 0 },
        { key: "test", title: "Test", order: 1 },
        { key: "deploy", title: "Deploy", order: 2 },
      ],
      workflowTemplate: wfDef,
    });
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "happy");

    let participantCtx: TemplateAggregateParticipantContext | null = null;
    const input: PublishTemplateAggregateInput = {
      attemptIds,
      prepared: aggregate,
      participants: (_db, ctx) => {
        participantCtx = ctx;
      },
    };

    const result = publishTemplateAggregateWithClient(getDb(), input);

    expect(result.outcome).toBe("published");
    if (result.outcome !== "published") return;

    // Mission committed with the prepared content.
    expect(result.mission.id).toBe(aggregate.mission.missionId);
    expect(result.mission.habitatId).toBe(habitatId);
    expect(result.mission.title).toBe("Sprint Task");
    expect(result.mission.status).toBe("not_started");
    expect(result.mission.version).toBe(1);

    // N Tasks committed, each POST_CUTOVER with a created event + envelope.
    expect(result.tasks).toHaveLength(3);
    for (let i = 0; i < result.tasks.length; i++) {
      const pub = result.tasks[i];
      const preparedTask = aggregate.tasks[i];
      expect(pub.task.id).toBe(preparedTask.proposal.prospectiveTaskId);
      expect(pub.task.missionId).toBe(aggregate.mission.missionId);
      expect(pub.task.creationIntegrity).toBe(TASK_CREATION_INTEGRITY_VERSION.POST_CUTOVER);
      expect(pub.event.taskId).toBe(pub.task.id);
      expect(pub.event.action).toBe("created");
      expect(pub.envelope.taskId).toBe(pub.task.id);
      expect(pub.envelope.lifecycleAction).toBe("created");
    }

    // Workflow + gates committed.
    expect(result.workflow).not.toBeNull();
    expect(result.workflow!.id).toBe(aggregate.workflow!.workflowId);
    expect(result.workflow!.status).toBe("active");
    const gateRows = getDb()
      .select()
      .from(taskWorkflowGates)
      .where(eq(taskWorkflowGates.workflowId, aggregate.workflow!.workflowId))
      .all();
    expect(gateRows).toHaveLength(2);
    expect(gateRows.map((g) => g.gateType).toSorted()).toEqual(["on_approve", "on_complete"]);

    // Usage count incremented.
    expect(templateUsageCount(template.id)).toBe(1);

    // Each attempt advanced to published_pending_observation (RECOVERING).
    for (const attemptId of attemptIds) {
      const attempt = getDb()
        .select()
        .from(taskCreationAttempts)
        .where(eq(taskCreationAttempts.id, attemptId))
        .all()[0];
      expect(attempt).toBeDefined();
      expect(attempt.state).toBe("published_pending_observation");
    }

    // Participant seam fired with the full aggregate context.
    expect(participantCtx).not.toBeNull();
    expect(participantCtx!.mission.id).toBe(aggregate.mission.missionId);
    expect(participantCtx!.tasks).toHaveLength(3);
    expect(participantCtx!.attemptIds).toEqual(attemptIds);
    expect(participantCtx!.prepared).toBe(aggregate);
  });

  it("publishes an aggregate with NO workflow (workflow branch is null)", () => {
    const template = createTemplate(); // no workflowTemplate
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "no-wf");

    const result = publishTemplateAggregateWithClient(getDb(), {
      attemptIds,
      prepared: aggregate,
    });

    expect(result.outcome).toBe("published");
    if (result.outcome !== "published") return;
    expect(result.workflow).toBeNull();
    expect(result.tasks).toHaveLength(3);
    expect(countRows().workflows).toBe(0);
    expect(countRows().gates).toBe(0);
  });

  it("resolves templateEntryMetadata overrides — pinned order applied via in-tx update", () => {
    // Template pins explicit orders that differ from the kernel's 0,1,2 allocation.
    const template = createTemplate({
      tasksTemplate: [
        { title: "First", order: 10 },
        { title: "Second", order: 20 },
        { title: "Third", order: 30 },
      ],
    });
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "order-override");

    const result = publishTemplateAggregateWithClient(getDb(), {
      attemptIds,
      prepared: aggregate,
    });
    expect(result.outcome).toBe("published");
    if (result.outcome !== "published") return;

    // Each task's order matches the template-pinned value (not the kernel's 0,1,2).
    expect(result.tasks[0].task.order).toBe(10);
    expect(result.tasks[1].task.order).toBe(20);
    expect(result.tasks[2].task.order).toBe(30);
  });
});

// ===========================================================================
// 2. ATOMICITY MATRIX — failure at EACH step rolls back the WHOLE aggregate.
// ===========================================================================

describe("publishTemplateAggregateWithClient — atomicity matrix (zero partial aggregate)", () => {
  /**
   * (a) GOVERNANCE VETO on Task #2 of 3 → NO Mission, NO Task #1, NO Task #3,
   *     NO Workflow, NO usage mutation. The tx never opens (governance runs
   *     BEFORE the tx; a veto returns {outcome:"vetoed"} without opening it).
   */
  it("(a) governance veto on Task #2 of 3 → zero Mission/Tasks/Workflow/usage mutation", async () => {
    // Enroll a vetoing interceptor that vetoes ONLY the task titled "VETO-THIS"
    // (Task #2). Tasks #1 and #3 are allowed. The handler receives
    // `(pluginCtx, transition)` where `transition.context.metadata.title` is
    // the proposal title (the prospective TransitionContext the runtime builds).
    await writePlugin(
      "veto-task2",
      `{
        manifest: {
          id: 'veto-task2', version: '1.0.0', description: 'veto task 2 only',
          contributions: [
            { kind: 'lifecycleInterceptor', scope: 'habitat', interceptorId: 'veto-on-2', phase: 'pre', event: 'taskCreated', priority: 1, requires: [] },
          ],
        },
        interceptors: {
          'veto-on-2': (pluginCtx, transition) => {
            const title = transition && transition.context && transition.context.metadata && transition.context.metadata.title;
            if (title === 'VETO-THIS') {
              return { allow: false, reason: 'vetoed task 2' };
            }
            return { allow: true };
          },
        },
      }`,
    );
    enrollInterceptor(habitatId, "veto-task2", "veto-on-2");

    const template = createTemplate({
      tasksTemplate: [
        { key: "t1", title: "Allow-1", order: 0 },
        { key: "t2", title: "VETO-THIS", order: 1 },
        { key: "t3", title: "Allow-3", order: 2 },
      ],
      workflowTemplate: {
        gates: [{ upstreamTaskKey: "t1", downstreamTaskKey: "t2", gateType: "on_complete" }],
      },
    });
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "veto");

    const before = countRows();
    const usageBefore = templateUsageCount(template.id);

    const result = publishTemplateAggregateWithClient(getDb(), {
      attemptIds,
      prepared: aggregate,
    });

    // The publisher returns the typed vetoed outcome (NOT a throw, NOT a
    // swallowed null). T9A-04: the `vetoes` list carries each vetoed Task's
    // decisive veto — here ONLY Task #2 (index 1) vetoed (Tasks #1 + #3 were
    // allowed). Allowed Tasks are NOT in the list.
    expect(result.outcome).toBe("vetoed");
    if (result.outcome !== "vetoed") return;
    expect(result.vetoes).toHaveLength(1);
    expect(result.vetoes[0].taskIndex).toBe(1);
    expect(result.vetoes[0].veto.reason).toBe("vetoed task 2");

    // ZERO partial aggregate: no Mission, no Tasks (including the allowed #1
    // and #3), no Workflow, no gates, no envelopes. The tx never opened.
    const after = countRows();
    expect(after.missions).toBe(before.missions);
    expect(after.tasks).toBe(before.tasks);
    expect(after.events).toBe(before.events);
    expect(after.workflows).toBe(before.workflows);
    expect(after.gates).toBe(before.gates);
    expect(after.envelopes).toBe(before.envelopes);

    // Usage count unchanged.
    expect(templateUsageCount(template.id)).toBe(usageBefore);

    // All three attempts are STILL pending (the tx never opened; no checkpoint).
    for (const attemptId of attemptIds) {
      const attempt = getDb()
        .select()
        .from(taskCreationAttempts)
        .where(eq(taskCreationAttempts.id, attemptId))
        .all()[0];
      expect(attempt.state).toBe("pending");
    }
  });

  /**
   * (a2) MULTI-VETO (T9A-04 — all-failures governance). Two `taskCreated`
   *        interceptors veto DIFFERENT Tasks (Task #0 AND Task #2 of a 3-Task
   *        template). The publisher evaluates ALL N Tasks + returns EVERY
   *        decisive veto in `vetoes` — NOT just the first. The tx never opens;
   *        nothing publishes. This is the load-bearing proof of the plan's
   *        "every valid Task in a batch is evaluated so the batch response
   *        contains each decisive governance failure" + "publishes nothing
   *        when any item fails".
   */
  it("(a2) multi-veto: two interceptors veto Task #0 + Task #2 → BOTH vetoes in the list; zero publish", async () => {
    // Two INDEPENDENT interceptors — one vetoes by task title "VETO-A"
    // (Task #0), the other vetoes by title "VETO-C" (Task #2). Task #1 is
    // allowed by both. This proves the loop evaluates ALL N Tasks rather
    // than returning on the first veto (the legacy first-veto behavior).
    await writePlugin(
      "veto-task-0",
      `{
        manifest: {
          id: 'veto-task-0', version: '1.0.0', description: 'veto task 0 only',
          contributions: [
            { kind: 'lifecycleInterceptor', scope: 'habitat', interceptorId: 'veto-on-0', phase: 'pre', event: 'taskCreated', priority: 1, requires: [] },
          ],
        },
        interceptors: {
          'veto-on-0': (pluginCtx, transition) => {
            const title = transition && transition.context && transition.context.metadata && transition.context.metadata.title;
            if (title === 'VETO-A') {
              return { allow: false, reason: 'vetoed task 0' };
            }
            return { allow: true };
          },
        },
      }`,
    );
    await writePlugin(
      "veto-task-2",
      `{
        manifest: {
          id: 'veto-task-2', version: '1.0.0', description: 'veto task 2 only',
          contributions: [
            { kind: 'lifecycleInterceptor', scope: 'habitat', interceptorId: 'veto-on-2', phase: 'pre', event: 'taskCreated', priority: 2, requires: [] },
          ],
        },
        interceptors: {
          'veto-on-2': (pluginCtx, transition) => {
            const title = transition && transition.context && transition.context.metadata && transition.context.metadata.title;
            if (title === 'VETO-C') {
              return { allow: false, reason: 'vetoed task 2' };
            }
            return { allow: true };
          },
        },
      }`,
    );
    enrollInterceptor(habitatId, "veto-task-0", "veto-on-0");
    enrollInterceptor(habitatId, "veto-task-2", "veto-on-2");

    const template = createTemplate({
      tasksTemplate: [
        { key: "a", title: "VETO-A", order: 0 },
        { key: "b", title: "Allow-B", order: 1 },
        { key: "c", title: "VETO-C", order: 2 },
      ],
      workflowTemplate: null,
    });
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "multi-veto");

    const before = countRows();
    const usageBefore = templateUsageCount(template.id);

    const result = publishTemplateAggregateWithClient(getDb(), {
      attemptIds,
      prepared: aggregate,
    });

    // T9A-04 — the `vetoes` list contains BOTH decisive Task-level vetoes.
    // Allowed Task #1 (index 1) is NOT in the list.
    expect(result.outcome).toBe("vetoed");
    if (result.outcome !== "vetoed") return;
    expect(result.vetoes).toHaveLength(2);
    // Vetoes appear in input-task-index order (the loop iterates 0, 1, 2 and
    // pushes vetoes as it encounters them).
    expect(result.vetoes[0].taskIndex).toBe(0);
    expect(result.vetoes[0].veto.reason).toBe("vetoed task 0");
    expect(result.vetoes[0].veto.interceptorKey).toContain("veto-on-0");
    expect(result.vetoes[1].taskIndex).toBe(2);
    expect(result.vetoes[1].veto.reason).toBe("vetoed task 2");
    expect(result.vetoes[1].veto.interceptorKey).toContain("veto-on-2");
    // Both pluginRunIds are real ledger records (sync pre-interceptors).
    expect(typeof result.vetoes[0].veto.pluginRunId).toBe("string");
    expect(typeof result.vetoes[1].veto.pluginRunId).toBe("string");

    // ZERO partial aggregate: no Mission, no Tasks (including allowed #1),
    // no Workflow, no gates, no envelopes. The tx never opened.
    const after = countRows();
    expect(after.missions).toBe(before.missions);
    expect(after.tasks).toBe(before.tasks);
    expect(after.events).toBe(before.events);
    expect(after.workflows).toBe(before.workflows);
    expect(after.gates).toBe(before.gates);
    expect(after.envelopes).toBe(before.envelopes);

    // Usage count unchanged.
    expect(templateUsageCount(template.id)).toBe(usageBefore);

    // All three attempts are STILL pending (the tx never opened; no
    // checkpoint). The milestone-1 publisher does NOT terminalize per-Task
    // attempts on veto (the consuming origin adapter owns that — T9A-05's
    // occurrence-publisher path terminalizes them via the helper).
    for (const attemptId of attemptIds) {
      const attempt = getDb()
        .select()
        .from(taskCreationAttempts)
        .where(eq(taskCreationAttempts.id, attemptId))
        .all()[0];
      expect(attempt.state).toBe("pending");
    }
  });

  /**
   * (b) PARTICIPANT THROW → full rollback. The participant runs AFTER the
   *     Mission + Tasks + Workflow + usage mutation commit; its throw rolls
   *     back the entire aggregate (including the kernel's per-Task writes).
   */
  it("(b) participant throw → Mission + Tasks + Workflow + usage mutation all roll back", () => {
    const template = createTemplate({
      tasksTemplate: [
        { key: "a", title: "A", order: 0 },
        { key: "b", title: "B", order: 1 },
      ],
      workflowTemplate: {
        gates: [{ upstreamTaskKey: "a", downstreamTaskKey: "b", gateType: "on_complete" }],
      },
    });
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "participant-throw");

    const before = countRows();
    const usageBefore = templateUsageCount(template.id);

    expect(() =>
      publishTemplateAggregateWithClient(getDb(), {
        attemptIds,
        prepared: aggregate,
        participants: () => {
          throw new Error("participant explosion");
        },
      }),
    ).toThrow("participant explosion");

    // ZERO partial aggregate: everything the tx wrote rolled back.
    const after = countRows();
    expect(after.missions).toBe(before.missions);
    expect(after.tasks).toBe(before.tasks);
    expect(after.events).toBe(before.events);
    expect(after.workflows).toBe(before.workflows);
    expect(after.gates).toBe(before.gates);
    expect(after.envelopes).toBe(before.envelopes);
    expect(templateUsageCount(template.id)).toBe(usageBefore);

    // The attempts returned to pending (the checkpoint UPDATE rolled back).
    for (const attemptId of attemptIds) {
      const attempt = getDb()
        .select()
        .from(taskCreationAttempts)
        .where(eq(taskCreationAttempts.id, attemptId))
        .all()[0];
      expect(attempt.state).toBe("pending");
    }
  });

  /**
   * (c) MISSION-INSERT FAILURE → nothing else commits. Injected by
   *     pre-inserting a Mission with the same prospective missionId (UNIQUE
   *     violation on the first in-tx write).
   */
  it("(c) Mission-insert failure → no Tasks, no Workflow, no usage mutation", () => {
    const template = createTemplate();
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "mission-fail");

    // Inject: pre-insert a Mission with the SAME prospective missionId. The
    // publisher's first in-tx write (tx.insert(missions)) hits UNIQUE → throws
    // → tx rolls back (nothing else ran).
    const now = new Date().toISOString();
    getDb()
      .insert(missions)
      .values({
        id: aggregate.mission.missionId,
        habitatId,
        columnId,
        title: "DUPLICATE-INJECTOR",
        createdBy: "injector",
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const before = countRows();
    const usageBefore = templateUsageCount(template.id);

    expect(() =>
      publishTemplateAggregateWithClient(getDb(), { attemptIds, prepared: aggregate }),
    ).toThrow();

    // No Tasks, no Workflow, no gates, no envelopes committed. The
    // DUPLICATE-INJECTOR Mission persists (the injection artifact), so the
    // Mission count is before+1 (the injector). Everything else is unchanged.
    const after = countRows();
    expect(after.tasks).toBe(before.tasks);
    expect(after.events).toBe(before.events);
    expect(after.workflows).toBe(before.workflows);
    expect(after.gates).toBe(before.gates);
    expect(after.envelopes).toBe(before.envelopes);
    expect(templateUsageCount(template.id)).toBe(usageBefore);

    // No Task references the prospective task IDs.
    for (const preparedTask of aggregate.tasks) {
      const taskRows = getDb()
        .select()
        .from(tasks)
        .where(eq(tasks.id, preparedTask.proposal.prospectiveTaskId))
        .all();
      expect(taskRows).toHaveLength(0);
    }
  });

  /**
   * (d) WORKFLOW-INSTANTIATION FAILURE → Mission + Tasks roll back too. The
   *     Workflow insert happens AFTER the Mission + all N Tasks published. A
   *     failure here MUST roll back the entire aggregate (the load-bearing
   *     atomicity proof — without the caller-owned tx, the Mission + Tasks
   *     would orphan).
   */
  it("(d) Workflow-instantiation failure → Mission + Tasks + envelopes all roll back", () => {
    const template = createTemplate({
      tasksTemplate: [
        { key: "a", title: "A", order: 0 },
        { key: "b", title: "B", order: 1 },
      ],
      workflowTemplate: {
        gates: [{ upstreamTaskKey: "a", downstreamTaskKey: "b", gateType: "on_complete" }],
      },
    });
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "wf-fail");

    // Inject: pre-insert a Workflow with the SAME prospective workflowId. The
    // publisher's workflow insert (AFTER Mission + Tasks committed in the tx)
    // hits UNIQUE → throws → tx rolls back EVERYTHING (Mission + Tasks +
    // events + envelopes + the failed workflow insert). The duplicate workflow
    // references a throwaway injector mission (the workflow.missionId FK
    // requires the mission to exist).
    const injectorMissionId = `injector-mission-${Date.now()}`;
    const now0 = new Date().toISOString();
    getDb()
      .insert(missions)
      .values({
        id: injectorMissionId,
        habitatId,
        columnId,
        title: "INJECTOR-MISSION",
        createdBy: "injector",
        createdAt: now0,
        updatedAt: now0,
      })
      .run();
    getDb()
      .insert(workflows)
      .values({
        id: aggregate.workflow!.workflowId,
        missionId: injectorMissionId,
        habitatId,
        resolvedVariables: {},
        status: "detached",
        createdBy: "injector",
      })
      .run();

    const before = countRows();
    const usageBefore = templateUsageCount(template.id);

    expect(() =>
      publishTemplateAggregateWithClient(getDb(), { attemptIds, prepared: aggregate }),
    ).toThrow();

    // ZERO partial aggregate. The DUPLICATE-INJECTOR workflow persists
    // (injection artifact, +1 workflow), but NO Mission, NO Tasks, NO events,
    // NO envelopes, NO gates committed for this publication.
    const after = countRows();
    expect(after.missions).toBe(before.missions);
    expect(after.tasks).toBe(before.tasks);
    expect(after.events).toBe(before.events);
    expect(after.gates).toBe(before.gates);
    expect(after.envelopes).toBe(before.envelopes);
    expect(templateUsageCount(template.id)).toBe(usageBefore);

    // The attempts returned to pending (the per-Task checkpoint UPDATEs
    // rolled back with the tx).
    for (const attemptId of attemptIds) {
      const attempt = getDb()
        .select()
        .from(taskCreationAttempts)
        .where(eq(taskCreationAttempts.id, attemptId))
        .all()[0];
      expect(attempt.state).toBe("pending");
    }
  });
});

// ===========================================================================
// 3. PARTICIPANTS SEAM — sentinel row commits with the aggregate AND rolls
//    back with it.
// ===========================================================================

describe("publishTemplateAggregateWithClient — participants seam", () => {
  it("participant write commits with the aggregate", () => {
    const template = createTemplate();
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "participant-commit");

    // The participant writes a sentinel mission_event row with distinctive
    // metadata. This mirrors how T8A's triage junction will commit in the
    // same tx as the aggregate.
    const result = publishTemplateAggregateWithClient(getDb(), {
      attemptIds,
      prepared: aggregate,
      participants: (db, ctx) => {
        db.insert(missionEvents)
          .values({
            id: `sentinel-${ctx.mission.id}`,
            missionId: ctx.mission.id,
            actorType: "system",
            actorId: "participant-test",
            action: "created",
            metadata: { sentinel: true, taskCount: ctx.tasks.length },
          })
          .run();
      },
    });

    expect(result.outcome).toBe("published");
    if (result.outcome !== "published") return;

    // The sentinel row committed with the aggregate.
    const sentinel = getDb()
      .select()
      .from(missionEvents)
      .where(eq(missionEvents.missionId, aggregate.mission.missionId))
      .all();
    expect(sentinel).toHaveLength(1);
    expect(sentinel[0].metadata).toMatchObject({ sentinel: true, taskCount: 3 });
  });

  it("participant receives the committed Mission + per-Task publications + attemptIds + prepared aggregate", () => {
    const template = createTemplate();
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "participant-ctx");

    let captured: TemplateAggregateParticipantContext | null = null;
    publishTemplateAggregateWithClient(getDb(), {
      attemptIds,
      prepared: aggregate,
      participants: (_db, ctx) => {
        captured = ctx;
      },
    });

    expect(captured).not.toBeNull();
    expect(captured!.mission.id).toBe(aggregate.mission.missionId);
    expect(captured!.mission.title).toBe("Sprint Task");
    expect(captured!.tasks).toHaveLength(3);
    expect(captured!.tasks[0].task.missionId).toBe(aggregate.mission.missionId);
    expect(captured!.attemptIds).toEqual(attemptIds);
    // The prepared aggregate is passed by reference.
    expect(captured!.prepared).toBe(aggregate);
  });
});

// ===========================================================================
// 4. INPUT CONTRACT — attemptIds length must match prepared.tasks length.
// ===========================================================================

describe("publishTemplateAggregateWithClient — input contract", () => {
  it("throws when attemptIds.length !== prepared.tasks.length", () => {
    const template = createTemplate({
      tasksTemplate: [{ title: "Solo", order: 0 }],
    });
    const aggregate = prepareRepresentativeAggregate(template);

    expect(() =>
      publishTemplateAggregateWithClient(getDb(), {
        attemptIds: ["a", "b", "c"], // 3 attempts for 1 task — mismatch
        prepared: aggregate,
      }),
    ).toThrow(/attemptIds\.length \(3\) must equal prepared\.tasks\.length \(1\)/);
  });

  it("throws when an attemptId is empty", () => {
    const template = createTemplate({
      tasksTemplate: [{ title: "Solo", order: 0 }],
    });
    const aggregate = prepareRepresentativeAggregate(template);

    expect(() =>
      publishTemplateAggregateWithClient(getDb(), {
        attemptIds: [""],
        prepared: aggregate,
      }),
    ).toThrow(/attemptIds\[0\] must be a non-empty string/);
  });
});

// ===========================================================================
// 5. LIVE — the publisher is reached in production since v0.32.0; this
//    section still guards the template-aggregate publication contract.
//    Legacy `applyTemplate` paths remain byte-identical as outer dispatchers.
// ===========================================================================

describe("publishTemplateAggregateWithClient — post-cutover wiring", () => {
  it("the publisher is exported and callable (reached in production since v0.32.0)", () => {
    // The function exists, is typed, and is the sole export of its module
    // alongside the closed outcome + input types. Reached in production by
    // every template-bearing origin since the Task-creation cutover (T11).
    expect(typeof publishTemplateAggregateWithClient).toBe("function");
    // A minimal end-to-end call exercises the wiring without asserting
    // anything beyond "the publisher runs and returns a closed outcome".
    const template = createTemplate({
      tasksTemplate: [{ title: "Dormancy Probe", order: 0 }],
    });
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "dormancy");
    const result = publishTemplateAggregateWithClient(getDb(), {
      attemptIds,
      prepared: aggregate,
    });
    const outcomes: PublishTemplateAggregateOutcome["outcome"][] = [
      "published",
      "vetoed",
      "guard_mismatch",
      "governance_denied",
    ];
    expect(outcomes).toContain(result.outcome);
  });
});

// ===========================================================================
// Workflow node integrity — selected-aggregate scope fencing (ADR-0002).
// The FINAL Workflow/gate writes are anchored to the SELECTED aggregate's
// generated Mission/Habitat. A prepared (tampered/stale/direct) contract
// whose scope does not name the selected aggregate — INCLUDING a mutually
// consistent foreign Workflow/gate aggregate — throws a descriptive
// integrity Error inside the aggregate tx and rolls the WHOLE published
// aggregate back (zero published domain aggregate; earlier
// reservation/governance ledger rows may legitimately remain).
// ===========================================================================

describe("workflow node integrity — template aggregate scope fencing", () => {
  /** A separately valid Mission + 2 Tasks in the SAME habitat (legal FKs). */
  function foreignMissionFixture(): { missionId: string; task1: string; task2: string } {
    const col = columnRepo.createColumn({ habitatId, name: "Foreign Col", order: 9 });
    const m = missionRepo.createMission({
      habitatId,
      columnId: col.id,
      title: "foreign-target",
      createdBy: "t",
    });
    const t1 = taskCrudRepo.createTask({ missionId: m.id, title: "ft1", createdBy: "t" }).id;
    const t2 = taskCrudRepo.createTask({ missionId: m.id, title: "ft2", createdBy: "t" }).id;
    return { missionId: m.id, task1: t1, task2: t2 };
  }

  it("a mutually consistent FOREIGN prepared Workflow/gate aggregate is rejected and rolls the whole aggregate back", () => {
    const template = createTemplate({
      tasksTemplate: [
        { key: "t1", title: "One", order: 0 },
        { key: "t2", title: "Two", order: 1 },
      ],
      workflowTemplate: {
        gates: [{ upstreamTaskKey: "t1", downstreamTaskKey: "t2", gateType: "on_complete" }],
      },
    });
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "foreign-scope");
    const foreign = foreignMissionFixture();

    // Tamper the prepared contract into a fully self-consistent FOREIGN
    // aggregate (Workflow + gates all name the foreign Mission and its
    // Tasks). Ordinary preparation never produces this; a direct/stale
    // caller can.
    aggregate.workflow!.missionId = foreign.missionId;
    aggregate.workflow!.gates = aggregate.workflow!.gates.map((g) => ({
      ...g,
      missionId: foreign.missionId,
      upstreamTaskId: foreign.task1,
      downstreamTaskId: foreign.task2,
    }));

    const before = countRows();
    const usageBefore = templateUsageCount(template.id);

    expect(() =>
      publishTemplateAggregateWithClient(getDb(), { attemptIds, prepared: aggregate }),
    ).toThrow(/does not name the selected aggregate Mission/);

    const after = countRows();
    expect(after.missions).toBe(before.missions);
    expect(after.tasks).toBe(before.tasks);
    expect(after.events).toBe(before.events);
    expect(after.workflows).toBe(before.workflows);
    expect(after.gates).toBe(before.gates);
    expect(after.envelopes).toBe(before.envelopes);
    expect(templateUsageCount(template.id)).toBe(usageBefore);
  });

  it("a gate endpoint drifting to a foreign-Mission Task fails the FINAL predicate and rolls the whole aggregate back", () => {
    const template = createTemplate({
      tasksTemplate: [
        { key: "t1", title: "One", order: 0 },
        { key: "t2", title: "Two", order: 1 },
      ],
      workflowTemplate: {
        gates: [{ upstreamTaskKey: "t1", downstreamTaskKey: "t2", gateType: "on_complete" }],
      },
    });
    const aggregate = prepareRepresentativeAggregate(template);
    const attemptIds = seedAttemptsForAggregate(aggregate, "endpoint-drift");
    const foreign = foreignMissionFixture();

    // Scope stays the selected aggregate's; only the downstream endpoint
    // drifts to the foreign Mission's task — the scope precheck passes but
    // the final conditional gate INSERT must match zero rows.
    aggregate.workflow!.gates[0]!.downstreamTaskId = foreign.task2;

    const before = countRows();
    const usageBefore = templateUsageCount(template.id);

    let thrown: unknown;
    try {
      publishTemplateAggregateWithClient(getDb(), { attemptIds, prepared: aggregate });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(String((thrown as Error).message)).toMatch(/matched no selected Mission/);

    const after = countRows();
    expect(after.missions).toBe(before.missions);
    expect(after.tasks).toBe(before.tasks);
    expect(after.workflows).toBe(before.workflows);
    expect(after.gates).toBe(before.gates);
    expect(after.envelopes).toBe(before.envelopes);
    expect(templateUsageCount(template.id)).toBe(usageBefore);
  });
});
