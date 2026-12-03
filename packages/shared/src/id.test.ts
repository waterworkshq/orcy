import { describe, expect, it } from "vitest";
import { taskIdForUrl, normalizeTaskId } from "./id.js";

describe("stored Task IDs in direct URLs", () => {
  it("survives the route's single prefix removal for plain and prefixed IDs", () => {
    for (const id of ["example", "feat-example"]) {
      expect(normalizeTaskId(decodeURIComponent(taskIdForUrl(id)))).toBe(id);
    }
  });
});
