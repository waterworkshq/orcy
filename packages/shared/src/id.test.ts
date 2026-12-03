import { describe, expect, it } from "vitest";
import { taskIdForUrl, normalizeTaskId } from "./id.js";

describe("stored Task IDs in direct URLs", () => {
  it("survives the route's single prefix removal for plain and prefixed IDs", () => {
    for (const id of ["example", "feat-example"]) {
      expect(normalizeTaskId(decodeURIComponent(taskIdForUrl(id)))).toBe(id);
    }
  });
  it("encodes reserved characters as a single path segment", () => {
    const encoded = taskIdForUrl("feat-a/b?c#d%e");
    expect(encoded).toBe("feat-feat-a%2Fb%3Fc%23d%25e");
    expect(normalizeTaskId(decodeURIComponent(encoded))).toBe("feat-a/b?c#d%e");
  });
});
