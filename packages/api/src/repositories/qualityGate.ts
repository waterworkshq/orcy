import { getDb } from "../db/index.js";
import {
  tasks,
  qualityChecklistTemplates,
  qualityChecklistItems,
  taskQualityChecklists,
  taskQualityChecklistItems,
} from "../db/schema/index.js";
import { eq, and, exists, sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { notFound, isAppError } from "../errors.js";
import type {
  QualityChecklistTemplate,
  QualityChecklistItem,
  TaskQualityChecklist,
  TaskQualityChecklistItem,
  TaskQualityReport,
} from "../models/index.js";
import {
  repositoryCreateError,
  repositoryNotFoundError,
  repositoryTransactionError,
  repositoryUpdateError,
} from "../errors/repository.js";

export function createTemplate(input: {
  name: string;
  description?: string | null;
  category: string;
  isRequired?: boolean | null;
  items: { title: string; description?: string | null; required?: boolean | null }[];
}): QualityChecklistTemplate {
  const db = getDb();
  const id = uuid();
  const now = new Date().toISOString();

  // One atomic aggregate: the template and every item commit together or not
  // at all, and the returned template is read on the same transaction. A
  // failed item write or readback must not leave a (by default required)
  // template that later Task starts adopt.
  try {
    return db.transaction(
      (tx) => {
        try {
          tx.insert(qualityChecklistTemplates)
            .values({
              id,
              name: input.name,
              description: input.description ?? "",
              category: input.category,
              isRequired: input.isRequired ?? true,
              createdAt: now,
              updatedAt: now,
            })
            .run();
        } catch (err) {
          throw repositoryCreateError("qualityChecklistTemplate", err as Error, id);
        }

        input.items.forEach((item, index) => {
          try {
            tx.insert(qualityChecklistItems)
              .values({
                id: uuid(),
                templateId: id,
                title: item.title,
                description: item.description ?? "",
                required: item.required ?? true,
                orderIndex: index,
                createdAt: now,
              })
              .run();
          } catch (err) {
            throw repositoryCreateError("qualityChecklistItem", err as Error, id);
          }
        });

        // Read on the transaction client: a failed read rolls the inserts back too.
        const template = tx
          .select()
          .from(qualityChecklistTemplates)
          .where(eq(qualityChecklistTemplates.id, id))
          .get() as QualityChecklistTemplate | undefined;
        if (!template) throw repositoryNotFoundError("qualityChecklistTemplate", id);
        return template;
      },
      { behavior: "immediate" },
    );
  } catch (err) {
    // The statement failures above rethrow unwrapped — never masked by a
    // generic transaction error.
    if (isAppError(err)) throw err;
    throw repositoryTransactionError("qualityChecklistTemplate", err as Error, id);
  }
}

export function getTemplateById(id: string): QualityChecklistTemplate | null {
  const db = getDb();
  return (
    (db
      .select()
      .from(qualityChecklistTemplates)
      .where(eq(qualityChecklistTemplates.id, id))
      .get() as QualityChecklistTemplate) ?? null
  );
}

export function getTemplateItems(templateId: string): QualityChecklistItem[] {
  const db = getDb();
  return db
    .select()
    .from(qualityChecklistItems)
    .where(eq(qualityChecklistItems.templateId, templateId))
    .orderBy(qualityChecklistItems.orderIndex)
    .all() as QualityChecklistItem[];
}

export function listTemplates(): QualityChecklistTemplate[] {
  const db = getDb();
  return db.select().from(qualityChecklistTemplates).all() as QualityChecklistTemplate[];
}

/** Client type shared by the ordinary `getDb()` handle and a transaction's tx. */
type QualityDbClient = ReturnType<typeof getDb>;

/**
 * Attaches one snapshot of `templateId` to the Task. One atomic aggregate
 * under the writer reservation: the snapshot and every item copied from the
 * template commit together or not at all, and the returned snapshot is read
 * on the same transaction. A failed item write must not leave a snapshot
 * that later attachment treats as existing and that the quality gate
 * evaluates as though it were the whole checklist.
 */
export function createTaskChecklist(taskId: string, templateId: string): TaskQualityChecklist {
  const id = uuid();
  try {
    return getDb().transaction(
      (tx) => createTaskChecklistWithClient(tx, taskId, templateId, id),
      { behavior: "immediate" },
    );
  } catch (err) {
    // The statement failures inside rethrow unwrapped — never masked by a
    // generic transaction error.
    if (isAppError(err)) throw err;
    throw repositoryTransactionError("taskQualityChecklist", err as Error, id);
  }
}

/**
 * Client primitive for the snapshot aggregate — runs on the caller-supplied
 * `client` (the tx from `db.transaction`, or the Task start's own tx through
 * `ensureTaskChecklistsWithClient`). Never calls `getDb()`, never opens a
 * nested tx. A failed statement rethrows its repository error so the
 * caller's transaction rolls every write back.
 */
function createTaskChecklistWithClient(
  client: QualityDbClient,
  taskId: string,
  templateId: string,
  id: string,
): TaskQualityChecklist {
  const now = new Date().toISOString();

  try {
    client
      .insert(taskQualityChecklists)
      .values({
        id,
        taskId,
        templateId,
        status: "pending",
        completedAt: null,
        completedBy: null,
        notes: "",
        createdAt: now,
      })
      .run();
  } catch (err) {
    throw repositoryCreateError("taskQualityChecklist", err as Error, id);
  }

  const items = client
    .select()
    .from(qualityChecklistItems)
    .where(eq(qualityChecklistItems.templateId, templateId))
    .orderBy(qualityChecklistItems.orderIndex)
    .all() as QualityChecklistItem[];
  for (const item of items) {
    try {
      client
        .insert(taskQualityChecklistItems)
        .values({
          id: uuid(),
          checklistId: id,
          itemId: item.id,
          isCompleted: false,
          completedBy: null,
          completedAt: null,
          evidenceUrl: null,
          notes: "",
        })
        .run();
    } catch (err) {
      throw repositoryCreateError("taskQualityChecklistItem", err as Error, id);
    }
  }

  // Read on the transaction client: a failed read rolls the inserts back too.
  const checklist = client
    .select()
    .from(taskQualityChecklists)
    .where(eq(taskQualityChecklists.id, id))
    .get() as TaskQualityChecklist | undefined;
  if (!checklist) throw repositoryNotFoundError("taskQualityChecklist", id);
  return checklist;
}

export function getTaskChecklistById(id: string): TaskQualityChecklist | null {
  const db = getDb();
  return (
    (db
      .select()
      .from(taskQualityChecklists)
      .where(eq(taskQualityChecklists.id, id))
      .get() as TaskQualityChecklist) ?? null
  );
}

export function getTaskChecklists(taskId: string): TaskQualityChecklist[] {
  const db = getDb();
  return db
    .select()
    .from(taskQualityChecklists)
    .where(eq(taskQualityChecklists.taskId, taskId))
    .all() as TaskQualityChecklist[];
}

export function getChecklistItems(checklistId: string): TaskQualityChecklistItem[] {
  const db = getDb();
  return db
    .select()
    .from(taskQualityChecklistItems)
    .where(eq(taskQualityChecklistItems.checklistId, checklistId))
    .all() as TaskQualityChecklistItem[];
}

export function updateChecklistItem(
  taskId: string,
  checklistId: string,
  checklistItemId: string,
  input: {
    isCompleted?: boolean;
    completedBy?: string | null;
    evidenceUrl?: string | null;
    notes?: string;
  },
): TaskQualityChecklistItem | null {
  const db = getDb();
  const now = new Date().toISOString();

  const updates: Partial<typeof taskQualityChecklistItems.$inferInsert> = {};
  if (input.isCompleted !== undefined) {
    updates.isCompleted = input.isCompleted;
    updates.completedBy = input.isCompleted ? (input.completedBy ?? null) : null;
    updates.completedAt = input.isCompleted ? now : null;
  }
  if (input.evidenceUrl !== undefined) updates.evidenceUrl = input.evidenceUrl;
  if (input.notes !== undefined) updates.notes = input.notes;

  // Writer-reserved (immediate) atomic aggregate: the item UPDATE and the same
  // owned checklist's status recalculation commit together or not at all.
  // Request-time Task/Mission/Habitat admission is NOT part of this fence; the
  // final SQL predicates bind item → instance checklist → URL Task.
  return db.transaction(
    (tx) => {
      const scoped = tx
        .select({ id: taskQualityChecklistItems.id })
        .from(taskQualityChecklistItems)
        .innerJoin(
          taskQualityChecklists,
          eq(taskQualityChecklistItems.checklistId, taskQualityChecklists.id),
        )
        .where(
          and(
            eq(taskQualityChecklistItems.id, checklistItemId),
            eq(taskQualityChecklistItems.checklistId, checklistId),
            eq(taskQualityChecklists.taskId, taskId),
          ),
        )
        .get();
      if (!scoped) return null;

      let updated: TaskQualityChecklistItem | undefined;
      try {
        const rows = tx
          .update(taskQualityChecklistItems)
          .set(updates)
          .where(
            and(
              eq(taskQualityChecklistItems.id, checklistItemId),
              eq(taskQualityChecklistItems.checklistId, checklistId),
              exists(
                tx
                  .select({ one: sql`1` })
                  .from(taskQualityChecklists)
                  .where(
                    and(
                      eq(taskQualityChecklists.id, checklistId),
                      eq(taskQualityChecklists.taskId, taskId),
                    ),
                  ),
              ),
            ),
          )
          .returning()
          .all() as TaskQualityChecklistItem[];
        updated = rows[0];
      } catch (err) {
        throw repositoryUpdateError("taskQualityChecklistItem", err as Error, checklistItemId);
      }
      // Zero matched rows after a positive lookup (the row was reparented or
      // removed between the scoped read and this statement): no effects.
      if (!updated) return null;

      recalcChecklistStatusWithClient(tx, taskId, checklistId);
      return updated;
    },
    { behavior: "immediate" },
  );
}

/**
 * Derives and persists the instance checklist's status on the supplied client
 * (the ordinary client for the public primitive, the aggregate's tx inside
 * `updateChecklistItem`). Every read/write is scoped to the exact
 * checklist → URL Task pair; a missing owned checklist or a zero-row scoped
 * status UPDATE throws a generic 404 so an enclosing transaction rolls back —
 * never a synthetic "pending" and never a committed item without its status.
 */
function recalcChecklistStatusWithClient(
  client: QualityDbClient,
  taskId: string,
  checklistId: string,
): string {
  const items = client
    .select()
    .from(taskQualityChecklistItems)
    .where(eq(taskQualityChecklistItems.checklistId, checklistId))
    .all() as TaskQualityChecklistItem[];
  const checklistRow = client
    .select()
    .from(taskQualityChecklists)
    .where(
      and(eq(taskQualityChecklists.id, checklistId), eq(taskQualityChecklists.taskId, taskId)),
    )
    .get() as TaskQualityChecklist | undefined;
  if (!checklistRow) {
    throw notFound("Quality checklist not found");
  }

  const template = checklistRow.templateId
    ? ((client
        .select()
        .from(qualityChecklistTemplates)
        .where(eq(qualityChecklistTemplates.id, checklistRow.templateId))
        .get() as QualityChecklistTemplate | undefined) ?? null)
    : null;
  const requiredItems = template?.isRequired
    ? items.filter((i) => {
        const templateItem = client
          .select()
          .from(qualityChecklistItems)
          .where(eq(qualityChecklistItems.id, i.itemId))
          .get() as QualityChecklistItem | undefined;
        return templateItem?.required ?? true;
      })
    : items;

  const completedRequired = requiredItems.filter((i) => i.isCompleted).length;
  const totalRequired = requiredItems.length;

  let status = "pending";
  if (completedRequired === totalRequired && totalRequired > 0) {
    status = "passed";
  } else if (completedRequired > 0) {
    status = "in_progress";
  }

  let statusRows: TaskQualityChecklist[];
  try {
    statusRows = client
      .update(taskQualityChecklists)
      .set({
        status,
        completedAt: status === "passed" ? new Date().toISOString() : null,
      })
      .where(
        and(eq(taskQualityChecklists.id, checklistId), eq(taskQualityChecklists.taskId, taskId)),
      )
      .returning()
      .all() as TaskQualityChecklist[];
  } catch (err) {
    throw repositoryUpdateError("taskQualityChecklist", err as Error, checklistId);
  }
  if (statusRows.length === 0) {
    throw notFound("Quality checklist not found");
  }

  return status;
}

export function updateChecklistStatus(taskId: string, checklistId: string): string {
  return recalcChecklistStatusWithClient(getDb(), taskId, checklistId);
}

/**
 * The `missingItems` entry the quality report and validation return for a
 * required template that has no snapshot on a Task a start can attach it to.
 */
export const REQUIRED_CHECKLIST_NOT_ATTACHED =
  "Required checklist not attached yet: start the Task to attach it";

export function getQualityReport(taskId: string): TaskQualityReport {
  const db = getDb();
  // Read the Task BEFORE enumerating its snapshots. The two reads are not one
  // consistent snapshot, so a start committing on another connection can land
  // between them. Status first, an observed `in_progress` is always followed
  // by the snapshots that start attached (they commit together), and an
  // observed `claimed`/`rejected` is judged against whatever snapshots the
  // later read shows. The reverse order could pair a pre-start empty
  // enumeration with a post-start status and answer `passed`.
  const task = db
    .select({ status: tasks.status, assignedAgentId: tasks.assignedAgentId })
    .from(tasks)
    .where(eq(tasks.id, taskId))
    .get();
  const checklists = getTaskChecklists(taskId);

  const reportChecklists: TaskQualityReport["checklists"] = [];
  const missingRequirements: TaskQualityReport["missingRequirements"] = [];
  let allPassed = true;

  for (const checklist of checklists) {
    const template = checklist.templateId ? getTemplateById(checklist.templateId) : null;
    const items = getChecklistItems(checklist.id);

    const reportItems = items.map((item) => {
      const templateItem = db
        .select()
        .from(qualityChecklistItems)
        .where(eq(qualityChecklistItems.id, item.itemId))
        .get();
      return {
        id: item.id,
        title: templateItem?.title ?? "Unknown",
        required: templateItem?.required ?? true,
        isCompleted: item.isCompleted,
        completedBy: item.completedBy,
        completedAt: item.completedAt,
        evidenceUrl: item.evidenceUrl,
        notes: item.notes,
      };
    });

    const completed = items.filter((i) => i.isCompleted).length;
    const requiredMissing = reportItems.filter((i) => i.required && !i.isCompleted);

    if (requiredMissing.length > 0 && template?.isRequired) {
      allPassed = false;
      missingRequirements.push({
        category: template?.category ?? "unknown",
        missingItems: requiredMissing.map((i) => i.title),
      });
    }

    reportChecklists.push({
      id: checklist.id,
      templateId: checklist.templateId ?? "",
      templateName: template?.name ?? "Unknown",
      category: template?.category ?? "unknown",
      required: template?.isRequired ?? true,
      status: checklist.status,
      progress: { total: items.length, completed },
      items: reportItems,
    });
  }

  // A locally owned claimed or rejected Task is one start away from
  // in_progress, and that start attaches its required snapshots. A required
  // template with no snapshot on it yet is therefore a pending requirement,
  // never a vacuous pass — the exact shape a start refused because the
  // attachment failed leaves behind. Only ABSENCE is read: a snapshot that
  // exists was judged on its own items above, never against today's template.
  // Every other status, and a Task claimed by a remote participant (whose
  // start attaches nothing), keeps the item-derived reading.
  if (task && task.assignedAgentId !== null && (task.status === "claimed" || task.status === "rejected")) {
    const requiredTemplates = db
      .select()
      .from(qualityChecklistTemplates)
      .where(eq(qualityChecklistTemplates.isRequired, true))
      .all() as QualityChecklistTemplate[];
    for (const template of requiredTemplates) {
      if (checklists.some((c) => c.templateId === template.id)) continue;
      allPassed = false;
      missingRequirements.push({
        category: template.category,
        missingItems: [REQUIRED_CHECKLIST_NOT_ATTACHED],
      });
    }
  }

  return {
    taskId,
    overallStatus: allPassed ? "passed" : "blocked",
    canApprove: allPassed,
    checklists: reportChecklists,
    missingRequirements,
  };
}

export function validateQualityGates(taskId: string): {
  passed: boolean;
  failures: { category: string; missingItems: string[] }[];
} {
  const report = getQualityReport(taskId);

  if (report.missingRequirements.length === 0) {
    return { passed: true, failures: [] };
  }

  return {
    passed: false,
    failures: report.missingRequirements,
  };
}

export function ensureTaskChecklists(taskId: string): void {
  // Writer-reserved: every missing required snapshot attaches in ONE
  // transaction, so a failed write leaves none of them behind.
  getDb().transaction((tx) => ensureTaskChecklistsWithClient(tx, taskId), { behavior: "immediate" });
}

/**
 * Client primitive for required-checklist attachment — attaches a snapshot
 * for every required template the Task does not already have one for, on the
 * caller-supplied `client`. The Task start supplies its own transaction so
 * the snapshots commit with the `in_progress` write or not at all. Never
 * calls `getDb()`, never opens a nested tx; a failed snapshot rethrows so
 * the caller's transaction rolls back.
 */
export function ensureTaskChecklistsWithClient(client: QualityDbClient, taskId: string): void {
  const templates = client
    .select()
    .from(qualityChecklistTemplates)
    .where(eq(qualityChecklistTemplates.isRequired, true))
    .all() as QualityChecklistTemplate[];

  for (const template of templates) {
    const existing = client
      .select()
      .from(taskQualityChecklists)
      .where(
        and(
          eq(taskQualityChecklists.taskId, taskId),
          eq(taskQualityChecklists.templateId, template.id),
        ),
      )
      .get();
    if (!existing) createTaskChecklistWithClient(client, taskId, template.id, uuid());
  }
}

export function seedDefaultTemplates(): void {
  const existing = listTemplates();
  if (existing.length > 0) return;

  createTemplate({
    name: "Code Review",
    category: "code_review",
    isRequired: true,
    items: [
      {
        title: "Code follows project conventions",
        required: true,
        description: "Code style, naming conventions, file structure",
      },
      { title: "No linting errors", required: true, description: "ESLint/Prettier checks pass" },
      {
        title: "TypeScript types are correct",
        required: true,
        description: "No type errors, proper type definitions",
      },
      {
        title: "Code is documented",
        required: false,
        description: "JSDoc comments for public APIs",
      },
    ],
  });

  createTemplate({
    name: "Testing",
    category: "testing",
    isRequired: true,
    items: [
      {
        title: "Unit tests added/updated",
        required: true,
        description: "New code has unit test coverage",
      },
      { title: "All tests pass", required: true, description: "npm test passes without errors" },
      {
        title: "Test coverage maintained",
        required: true,
        description: "Coverage does not decrease",
      },
      {
        title: "Integration tests updated",
        required: false,
        description: "API integration tests reflect changes",
      },
    ],
  });

  createTemplate({
    name: "Documentation",
    category: "documentation",
    isRequired: true,
    items: [
      {
        title: "README updated",
        required: false,
        description: "Project README reflects changes if needed",
      },
      {
        title: "API documentation updated",
        required: true,
        description: "API endpoints documented",
      },
      { title: "Changelog entry", required: false, description: "CHANGELOG.md updated" },
    ],
  });

  createTemplate({
    name: "Deployment",
    category: "deployment",
    isRequired: true,
    items: [
      {
        title: "Build succeeds",
        required: true,
        description: "npm run build completes successfully",
      },
      {
        title: "Environment variables documented",
        required: false,
        description: "New env vars are documented",
      },
      {
        title: "Rollback plan exists",
        required: false,
        description: "Can revert changes if needed",
      },
    ],
  });
}
