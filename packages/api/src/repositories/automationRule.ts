import { getDb } from "../db/index.js";
import { automationRules, automationRuleRevisions } from "../db/schema/index.js";
import { eq, and, asc, desc, sql, getTableColumns } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import {
  repositoryCreateError,
  repositoryNotFoundError,
  repositoryUpdateError,
  repositoryDeleteError,
} from "../errors/repository.js";
import { badRequest, conflict, forbidden, notFound } from "../errors.js";
import { humanCanAccessHabitat } from "./teamMember.js";
import { validatePersistedCondition } from "../models/automationConditionSchema.js";
import { getApprovalGatedEvent, requiresEventApproval } from "../models/automationEventApproval.js";
import { createRuleRevision, getLatestRuleRevision, type RevisionAuthor } from "./automationRuleRevision.js";
import type {
  AutomationRule,
  CreateAutomationRuleInput,
  UpdateAutomationRuleInput,
  AutomationTriggerType,
} from "@orcy/shared";

/**
 * Author attribution for revisions minted by repository mutations when the
 * caller does not supply one (the route layer passes the authenticated human).
 */
const REPOSITORY_FALLBACK_AUTHOR: RevisionAuthor = {
  type: "system",
  id: "automationRuleRepository",
};

/**
 * Rule write + immutable-revision write in ONE manual `BEGIN IMMEDIATE`
 * transaction (the `scheduledOccurrenceReservation` precedent — NOT drizzle's
 * deferred `db.transaction`), so a revision always exists for every persisted
 * rule state and no reader can observe the rule without its revision.
 */
function withRuleWriteTransaction<T>(fn: () => T): T {
  const db = getDb();
  db.run(sql`BEGIN IMMEDIATE`);
  try {
    const result = fn();
    db.run(sql`COMMIT`);
    return result;
  } catch (err) {
    try {
      db.run(sql`ROLLBACK`);
    } catch {
      // already rolled back
    }
    throw err;
  }
}

function automationRuleFields() {
  const { approvedEvent: _, ...fields } = getTableColumns(automationRules);
  return fields;
}

function requireRuleHabitatAccess(habitatId: string, userId: string): void {
  if (!humanCanAccessHabitat(habitatId, userId)) {
    throw forbidden("You do not have access to this habitat", "BOARD_ACCESS_DENIED");
  }
}

export function createAutomationRule(
  input: CreateAutomationRuleInput,
  opts?: { approveEvent?: boolean },
): AutomationRule {
  const db = getDb();
  const id = uuid();
  const now = new Date().toISOString();

  return withRuleWriteTransaction(() => {
    const eventType = opts?.approveEvent ? getApprovalGatedEvent(input.trigger) : null;
    if (eventType) requireRuleHabitatAccess(input.habitatId, input.createdBy);
    try {
      db.insert(automationRules)
        .values({
          id,
          habitatId: input.habitatId,
          name: input.name,
          description: input.description ?? "",
          enabled: input.enabled ?? false,
          approvedEvent: eventType,
          priority: input.priority ?? 0,
          trigger: input.trigger as unknown as Record<string, unknown>,
          condition: (input.condition ?? { type: "always" }) as unknown as Record<string, unknown>,
          actions: input.actions as unknown as Record<string, unknown>[],
          cooldownSeconds: input.cooldownSeconds ?? 300,
          maxRunsPerHour: input.maxRunsPerHour ?? 30,
          createdBy: input.createdBy,
          createdAt: now,
          updatedAt: now,
          lastRunAt: null,
        })
        .run();
    } catch (err) {
      throw repositoryCreateError("automationRule", err as Error, id);
    }

    const created = getAutomationRuleById(id);
    if (!created) throw repositoryNotFoundError("automationRule", id);
    createRuleRevision(created, { type: "human", id: input.createdBy });
    return created;
  });
}

export function getAutomationRuleById(id: string): AutomationRule | null {
  const db = getDb();
  const row = db.select(automationRuleFields()).from(automationRules).where(eq(automationRules.id, id)).get();
  return row ? (row as unknown as AutomationRule) : null;
}

/** Read the displayed rule and its review token from one SQLite snapshot. */
export function getAutomationRuleForReview(id: string) {
  const db = getDb();
  const latestRevisionId = db
    .select({ id: automationRuleRevisions.id })
    .from(automationRuleRevisions)
    .where(eq(automationRuleRevisions.ruleId, automationRules.id))
    .orderBy(desc(automationRuleRevisions.revisionNumber))
    .limit(1);
  const row = db.select({
    ...automationRuleFields(),
    approvedEvent: automationRules.approvedEvent,
    revisionId: sql<string | null>`(${latestRevisionId})`,
  }).from(automationRules).where(eq(automationRules.id, id)).get();
  if (!row) return null;
  const { approvedEvent: approved, revisionId, ...fields } = row;
  const rule = fields as unknown as AutomationRule;
  const eventType = getApprovalGatedEvent(rule.trigger);
  return eventType
    ? { ...rule, eventApproval: { eventType, revisionId, approved: approved === eventType } }
    : rule;
}

export function listAutomationRulesByHabitat(habitatId: string): AutomationRule[] {
  const db = getDb();
  return db
    .select(automationRuleFields())
    .from(automationRules)
    .where(eq(automationRules.habitatId, habitatId))
    .orderBy(asc(automationRules.priority))
    .all() as unknown as AutomationRule[];
}

export function getEnabledRulesByHabitat(habitatId: string): AutomationRule[] {
  const db = getDb();
  return db
    .select(automationRuleFields())
    .from(automationRules)
    .where(and(eq(automationRules.habitatId, habitatId), eq(automationRules.enabled, true)))
    .orderBy(asc(automationRules.priority))
    .all() as unknown as AutomationRule[];
}

export function getEnabledRulesByHabitatAndTrigger(
  habitatId: string,
  triggerType: AutomationTriggerType,
): AutomationRule[] {
  const db = getDb();
  return db
    .select(automationRuleFields())
    .from(automationRules)
    .where(and(
      eq(automationRules.habitatId, habitatId),
      eq(automationRules.enabled, true),
      requiresEventApproval(triggerType) ? eq(automationRules.approvedEvent, triggerType) : undefined,
    ))
    .orderBy(asc(automationRules.priority))
    .all()
    .filter((rule) => matchesTriggerType(rule as unknown as AutomationRule, triggerType)) as unknown as AutomationRule[];
}

function matchesTriggerType(rule: AutomationRule, triggerType: AutomationTriggerType): boolean {
  const trigger = rule.trigger;
  if (trigger.type === "event" && trigger.eventType === triggerType) return true;
  if (trigger.type === "scan" && trigger.scanType === triggerType) return true;
  return false;
}

/**
 * Mutates the live rule and appends the new immutable executable revision in
 * one immediate transaction. `author` attribution is additive: existing
 * callers compile unchanged (the fallback author records the repository seam);
 * route callers pass the authenticated human.
 */
export function updateAutomationRule(
  id: string,
  updates: UpdateAutomationRuleInput,
  opts?: { author?: RevisionAuthor; enableOperatorId?: string },
): AutomationRule {
  const db = getDb();
  const now = new Date().toISOString();

  return withRuleWriteTransaction(() => {
    const current = getAutomationRuleById(id);
    if (!current) throw repositoryNotFoundError("automationRule", id);
    const currentEvent = getApprovalGatedEvent(current.trigger);
    const incomingEvent = getApprovalGatedEvent(updates.trigger);
    const operatorId = opts?.enableOperatorId ??
      (opts?.author?.type === "human" ? opts.author.id : undefined);
    if ((currentEvent || incomingEvent) && operatorId !== undefined) {
      requireRuleHabitatAccess(current.habitatId, operatorId);
    }
    if (opts?.enableOperatorId !== undefined) {
      const outcome = validatePersistedCondition(current.condition);
      if (!outcome.valid) {
        throw badRequest(
          "Stored condition is invalid and must be repaired before the rule can be enabled",
          { issues: outcome.issues, diagnostic: outcome.diagnostic },
        );
      }
    }

    const set: Record<string, unknown> = { updatedAt: now };
    if (updates.name !== undefined) set.name = updates.name;
    if (updates.description !== undefined) set.description = updates.description;
    if (updates.enabled !== undefined) set.enabled = updates.enabled;
    if (updates.priority !== undefined) set.priority = updates.priority;
    if (updates.trigger !== undefined) {
      set.trigger = updates.trigger as unknown as Record<string, unknown>;
      if (currentEvent !== incomingEvent) {
        set.approvedEvent = null;
      }
    }
    if (updates.condition !== undefined)
      set.condition = updates.condition as unknown as Record<string, unknown>;
    if (updates.actions !== undefined)
      set.actions = updates.actions as unknown as Record<string, unknown>[];
    if (updates.cooldownSeconds !== undefined) set.cooldownSeconds = updates.cooldownSeconds;
    if (updates.maxRunsPerHour !== undefined) set.maxRunsPerHour = updates.maxRunsPerHour;

    try {
      db.update(automationRules).set(set).where(eq(automationRules.id, id)).run();
    } catch (err) {
      throw repositoryUpdateError("automationRule", err as Error, id);
    }

    const updated = getAutomationRuleById(id);
    if (!updated) throw repositoryNotFoundError("automationRule", id);
    createRuleRevision(updated, opts?.author ?? REPOSITORY_FALLBACK_AUTHOR);
    return updated;
  });
}

/** Approve the reviewed event and rule revision in the same transaction as the write. */
export function approveAutomationEvent(input: {
  ruleId: string;
  habitatId: string;
  eventType: string;
  revisionId: string | null;
  author: RevisionAuthor;
}): AutomationRule {
  return withRuleWriteTransaction(() => {
    const rule = getAutomationRuleById(input.ruleId);
    if (!rule || rule.habitatId !== input.habitatId) throw notFound("Rule not found");

    requireRuleHabitatAccess(rule.habitatId, input.author.id);
    const latest = getLatestRuleRevision(rule.id);
    if (getApprovalGatedEvent(rule.trigger) !== input.eventType ||
        (latest?.id ?? null) !== input.revisionId) {
      throw conflict("Rule changed since review. Reload it before approving the event");
    }

    const outcome = validatePersistedCondition(rule.condition);
    if (!outcome.valid) {
      throw badRequest("Stored condition is invalid and must be repaired before approval", {
        issues: outcome.issues,
        diagnostic: outcome.diagnostic,
      });
    }

    const updated = getDb()
      .update(automationRules)
      .set({ approvedEvent: input.eventType, updatedAt: new Date().toISOString() })
      .where(eq(automationRules.id, rule.id))
      .returning(automationRuleFields())
      .get() as unknown as AutomationRule;
    createRuleRevision(updated, input.author);
    return updated;
  });
}

export function setRuleEnabled(id: string, enabled: boolean, enableOperatorId?: string): AutomationRule {
  return updateAutomationRule(id, { enabled }, { enableOperatorId });
}

export function recordRuleLastRun(id: string, lastRunAt: string): AutomationRule {
  const db = getDb();
  const now = new Date().toISOString();
  try {
    db.update(automationRules)
      .set({ lastRunAt, updatedAt: now })
      .where(eq(automationRules.id, id))
      .run();
  } catch (err) {
    throw repositoryUpdateError("automationRule", err as Error, id);
  }
  const updated = getAutomationRuleById(id);
  if (!updated) throw repositoryNotFoundError("automationRule", id);
  return updated;
}

export function deleteAutomationRule(id: string): boolean {
  const db = getDb();
  try {
    const result = db.delete(automationRules).where(eq(automationRules.id, id)).run();
    return result.changes === undefined || result.changes > 0;
  } catch (err) {
    throw repositoryDeleteError("automationRule", err as Error, id);
  }
}

export function getMostRecentEnabledRuleByTrigger(
  habitatId: string,
  triggerType: AutomationTriggerType,
): AutomationRule | null {
  const rules = getEnabledRulesByHabitatAndTrigger(habitatId, triggerType);
  return rules.length > 0 ? rules[0] : null;
}

export function countRulesByHabitat(habitatId: string): number {
  const db = getDb();
  const result = db
    .select({ count: sql<number>`count(*)` })
    .from(automationRules)
    .where(eq(automationRules.habitatId, habitatId))
    .get();
  return result?.count ?? 0;
}

export function listAllRulesForHabitatDescending(habitatId: string): AutomationRule[] {
  const db = getDb();
  return db
    .select(automationRuleFields())
    .from(automationRules)
    .where(eq(automationRules.habitatId, habitatId))
    .orderBy(desc(automationRules.priority))
    .all() as unknown as AutomationRule[];
}
