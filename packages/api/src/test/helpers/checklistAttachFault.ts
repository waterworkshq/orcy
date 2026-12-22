/**
 * Test-only snapshot fixtures and deterministic snapshot write faults for the
 * required-checklist attachment proofs (issue #346): real statement triggers,
 * no repository or DB mock.
 *
 * ITEM fault — aborts an item INSERT only once that snapshot's parent row
 * AND an earlier item of the same snapshot already exist, i.e. on the SECOND
 * item, after the parent and the first item were written in the same
 * transaction. A snapshot whose parent is not written first, or that writes
 * no second item, never reaches it: a proof that expected the fault must
 * also assert {@link ATTACH_FAULT_MESSAGE} on the failure — its `cause`
 * message, or the server log for a served proof, never the HTTP body — so a
 * pass cannot come from a fault that never fired. Every template used under
 * this fault therefore needs at least two items.
 *
 * PARENT fault — aborts the snapshot parent INSERT itself, so no snapshot at
 * all is written. This is the case where writing parent and items as one
 * unit decides nothing: what must not happen is a Task that starts without
 * its required checklist and reads as gate-passed.
 */
import { sql } from "drizzle-orm";
import { v4 as uuid } from "uuid";
import { getDb } from "../../db/index.js";
import {
  createTaskChecklistWithClient,
  ensureTaskChecklistsWithClient,
} from "../../repositories/qualityGate.js";

export const ATTACH_FAULT = "tqc_attach_fault";
export const ATTACH_FAULT_MESSAGE = "snapshot item storage unavailable";
export const PARENT_FAULT = "tqc_attach_parent_fault";
export const PARENT_FAULT_MESSAGE = "snapshot storage unavailable";

const ATTACH_FAULT_SQL = `CREATE TRIGGER ${ATTACH_FAULT} BEFORE INSERT ON task_quality_checklist_items
WHEN EXISTS (SELECT 1 FROM task_quality_checklists WHERE id = NEW.checklist_id)
 AND EXISTS (SELECT 1 FROM task_quality_checklist_items WHERE checklist_id = NEW.checklist_id)
BEGIN
  SELECT RAISE(ABORT, '${ATTACH_FAULT_MESSAGE}');
END`;

const PARENT_FAULT_SQL = `CREATE TRIGGER ${PARENT_FAULT} BEFORE INSERT ON task_quality_checklists
BEGIN
  SELECT RAISE(ABORT, '${PARENT_FAULT_MESSAGE}');
END`;

export function armAttachFault(): void {
  getDb().run(sql.raw(ATTACH_FAULT_SQL));
}

export function disarmAttachFault(): void {
  getDb().run(sql.raw(`DROP TRIGGER IF EXISTS ${ATTACH_FAULT}`));
}

export function armParentFault(): void {
  getDb().run(sql.raw(PARENT_FAULT_SQL));
}

export function disarmParentFault(): void {
  getDb().run(sql.raw(`DROP TRIGGER IF EXISTS ${PARENT_FAULT}`));
}

/** Test-only setup: attach one snapshot through the client primitive in its own immediate transaction. */
export function createChecklistSnapshot(taskId: string, templateId: string) {
  const id = uuid();
  return getDb().transaction(
    (tx) => createTaskChecklistWithClient(tx, taskId, templateId, id),
    { behavior: "immediate" },
  );
}

/** Test-only setup: attach every missing required snapshot through the client primitive in its own immediate transaction. */
export function ensureRequiredChecklists(taskId: string): void {
  getDb().transaction((tx) => ensureTaskChecklistsWithClient(tx, taskId), {
    behavior: "immediate",
  });
}
