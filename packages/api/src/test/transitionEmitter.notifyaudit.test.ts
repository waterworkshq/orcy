import { describe, it, expect, vi } from "vitest";
import { NOTIFY_TASK_EVENT_ACTIONS } from "../services/tasks/transition-emitter.js";
import * as habitatSkillService from "../services/habitatSkillService.js";

import * as taskLifecycle from "../services/tasks/task-lifecycle.js";
import * as pulseService from "../services/pulseService.js";
import * as commentService from "../services/commentService.js";

describe("notifyTaskEvent consumer audit", () => {
  it("exports the list of currently-firing event actions", () => {
    expect(NOTIFY_TASK_EVENT_ACTIONS).toEqual([
      "completed",
      "approved",
      "rejected",
      "failed",
    ]);
  });

  it("habitatSkillService registers one Task event listener", () => {
    const taskRegistration = vi.spyOn(taskLifecycle, "onTaskEvent").mockReturnValue(() => {});
    const pulseRegistration = vi.spyOn(pulseService, "onPulseCreated").mockReturnValue(() => {});
    const commentRegistration = vi.spyOn(commentService, "onCommentCreated").mockReturnValue(() => {});
    try {
      habitatSkillService.initSkillHooks();
      expect(taskRegistration).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
    } finally {
      taskRegistration.mockRestore();
      pulseRegistration.mockRestore();
      commentRegistration.mockRestore();
    }
  });
});
