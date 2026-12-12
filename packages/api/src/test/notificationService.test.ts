import { describe, it, expect, beforeEach, vi } from "vitest";

vi.mock("../repositories/notificationPreferences.js", () => ({
  getPreferences: vi.fn(),
  getHabitatOverride: vi.fn(() => null),
}));
vi.mock("../repositories/task.js", () => ({ getTaskById: vi.fn() }));
vi.mock("../repositories/mission.js", () => ({ getMissionById: vi.fn() }));
vi.mock("../repositories/habitat.js", () => ({ getHabitatById: vi.fn() }));
vi.mock("../repositories/user.js", () => ({
  getActorName: vi.fn(() => "Fixture Actor"),
  getUserEmail: vi.fn(),
  getAdmins: vi.fn(() => []),
}));
vi.mock("../repositories/watcher.js", () => ({ getWatcherUserIdsForTask: vi.fn() }));
vi.mock("../repositories/teamMember.js", () => ({
  humansWithHabitatAccess: vi.fn((_habitatId: string, userIds: string[]) =>
    new Set(userIds.filter((id) => id === "a1")),
  ),
}));
vi.mock("../services/emailService.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/emailService.js")>()),
  isConfigured: vi.fn(),
  sendEmail: vi.fn(),
}));
vi.mock("drizzle-orm", async () => {
  const actual = await vi.importActual("drizzle-orm");
  return { ...actual, eq: vi.fn((_c, _v) => ({ _type: "eq" })) };
});

import { getPreferences } from "../repositories/notificationPreferences.js";
import { getTaskById } from "../repositories/task.js";
import { getUserEmail } from "../repositories/user.js";
import { isConfigured, sendEmail } from "../services/emailService.js";

import { processEvent } from "../services/notificationService.js";

describe("notificationService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns early when email not configured", async () => {
    vi.mocked(isConfigured).mockReturnValue(false);
    await processEvent("task.assigned", "h1", { taskId: "t1" });
    expect(getTaskById).not.toHaveBeenCalled();
  });

  it("returns early when task not found", async () => {
    vi.mocked(isConfigured).mockReturnValue(true);
    vi.mocked(getTaskById).mockReturnValue(null);
    await processEvent("task.assigned", "h1", { taskId: "t1" });
  });

  it("sends task.assigned when enabled and suppresses it when opted out", async () => {
    vi.mocked(isConfigured).mockReturnValue(true);
    vi.mocked(getTaskById).mockReturnValue({
      id: "t1",
      missionId: "m1",
      title: "T",
      assignedAgentId: "a1",
    } as any);
    vi.mocked(getUserEmail).mockReturnValue("assignee@example.test");
    vi.mocked(getPreferences).mockReturnValue({ taskAssigned: true } as any);
    const data = { taskId: "t1", actorId: "u1" };
    await processEvent("task.assigned", "h1", data);
    expect(sendEmail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      to: "assignee@example.test",
      subject: "Task assigned to you: T",
    }));

    vi.mocked(sendEmail).mockClear();
    vi.mocked(getPreferences).mockReturnValue({ taskAssigned: false } as any);
    await processEvent("task.assigned", "h1", data);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("sends the priority change when enabled and suppresses it when opted out", async () => {
    vi.mocked(isConfigured).mockReturnValue(true);
    vi.mocked(getTaskById).mockReturnValue({
      id: "t1",
      missionId: "m1",
      title: "T",
      assignedAgentId: "a1",
    } as any);
    vi.mocked(getUserEmail).mockReturnValue("assignee@example.test");
    vi.mocked(getPreferences).mockReturnValue({ taskPriorityChanged: true } as any);
    const data = {
      taskId: "t1",
      oldPriority: "low",
      newPriority: "critical",
    };
    await processEvent("task.priority_changed", "h1", data);
    expect(sendEmail).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      to: "assignee@example.test",
      subject: "Task priority changed: T",
    }));
    const [envelope] = vi.mocked(sendEmail).mock.calls[0];
    expect(envelope.html).toContain(">LOW</td>");
    expect(envelope.html).toContain(">CRITICAL</td>");

    vi.mocked(sendEmail).mockClear();
    vi.mocked(getPreferences).mockReturnValue({ taskPriorityChanged: false } as any);
    await processEvent("task.priority_changed", "h1", data);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
