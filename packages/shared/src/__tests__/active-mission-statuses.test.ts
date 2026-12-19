import { describe, it, expect } from "vitest";
import { ACTIVE_MISSION_STATUSES } from "../types/index.js";

describe("ACTIVE_MISSION_STATUSES", () => {
  it("contains exactly the Mission statuses that accept a new Task", () => {
    expect([...ACTIVE_MISSION_STATUSES].sort()).toEqual(["in_progress", "not_started", "review"]);
  });
});
