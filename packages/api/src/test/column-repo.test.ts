import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, initTestDb } from "../db/index.js";
import { createColumn, resolveImportColumn } from "../repositories/column.js";
import { createHabitat } from "../repositories/habitat.js";

describe("column repository: resolveImportColumn", () => {
  let habitatId: string;

  beforeEach(async () => {
    await initTestDb();
    habitatId = createHabitat({ name: "Import target" }).id;
  });

  afterEach(() => {
    closeDb();
  });

  it("returns Todo column by exact name", () => {
    createColumn({ habitatId, name: "Backlog", order: 0 });
    createColumn({ habitatId, name: "TODO", order: 1 });
    const todo = createColumn({ habitatId, name: "Todo", order: 2 });
    expect(resolveImportColumn(habitatId)).toEqual({ columnId: todo.id });
  });

  it("returns case-insensitive match", () => {
    const todo = createColumn({ habitatId, name: "TODO" });
    expect(resolveImportColumn(habitatId)?.columnId).toBe(todo.id);
  });

  it("returns first non-terminal when no Todo", () => {
    const otherHabitat = createHabitat({ name: "Other habitat" });
    createColumn({ habitatId: otherHabitat.id, name: "Todo" });
    createColumn({ habitatId, name: "Done", isTerminal: true, order: 0 });
    createColumn({ habitatId, name: "Later", order: 3 });
    const backlog = createColumn({ habitatId, name: "Backlog", order: 1 });
    expect(resolveImportColumn(habitatId)).toEqual({
      columnId: backlog.id,
      warning: "No 'Todo' column found; using 'Backlog' as import target",
    });
  });

  it("returns null when nothing matches", () => {
    expect(resolveImportColumn(habitatId)).toBeNull();
  });
});
