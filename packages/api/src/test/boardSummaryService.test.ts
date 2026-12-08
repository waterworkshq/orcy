import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const repoMocks = vi.hoisted(() => ({
  getHabitatWithColumnsAndTasks: vi.fn(),
  getMissionsByHabitatId: vi.fn(),
  getTasksByHabitatId: vi.fn(),
  getEventsByHabitatId: vi.fn(),
  getMissionEventsByHabitatId: vi.fn(),
  getTaskEventCountsByPeriods: vi.fn(),
  getMissionEventCountsByPeriods: vi.fn(),
  listAgents: vi.fn(),
  getRemoteParticipantsByHabitat: vi.fn(),
}));

vi.mock("../repositories/habitat.js", () => ({
  getHabitatWithColumnsAndTasks: repoMocks.getHabitatWithColumnsAndTasks,
}));
vi.mock("../repositories/mission.js", () => ({
  getMissionsByHabitatId: repoMocks.getMissionsByHabitatId,
}));
vi.mock("../repositories/task.js", () => ({
  getTasksByHabitatId: repoMocks.getTasksByHabitatId,
}));
vi.mock("../repositories/event.js", () => ({
  getEventsByHabitatId: repoMocks.getEventsByHabitatId,
  getMissionEventsByHabitatId: repoMocks.getMissionEventsByHabitatId,
  getTaskEventCountsByPeriods: repoMocks.getTaskEventCountsByPeriods,
  getMissionEventCountsByPeriods: repoMocks.getMissionEventCountsByPeriods,
}));
vi.mock("../repositories/agent.js", () => ({
  listAgents: repoMocks.listAgents,
}));
vi.mock("../repositories/remoteParticipant.js", () => ({
  getRemoteParticipantsByHabitat: repoMocks.getRemoteParticipantsByHabitat,
}));

import { generateHabitatSummary } from "../services/boardSummaryService.js";

const NOW = new Date("2026-05-27T12:00:00.000Z");

function iso(minutesAgo: number): string {
  return new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();
}

function setupSummaryData(tasks: Array<Record<string, unknown>>) {
  repoMocks.getHabitatWithColumnsAndTasks.mockReturnValue({
    habitat: { id: "habitat-1", name: "Summary Habitat", description: "" },
    columns: [{ id: "column-1", name: "Todo", isTerminal: false }],
  });
  repoMocks.getMissionsByHabitatId.mockReturnValue({
    missions: [
      {
        id: "mission-1",
        columnId: "column-1",
        title: "Summary Mission",
        status: "not_started",
        priority: "medium",
        dependsOn: [],
      },
    ],
  });
  repoMocks.getTasksByHabitatId.mockReturnValue({ tasks });
  repoMocks.getEventsByHabitatId.mockReturnValue({ events: [] });
  repoMocks.getMissionEventsByHabitatId.mockReturnValue({ events: [] });
  repoMocks.getTaskEventCountsByPeriods.mockReturnValue(new Map());
  repoMocks.getMissionEventCountsByPeriods.mockReturnValue(new Map());
  repoMocks.listAgents.mockReturnValue([]);
  repoMocks.getRemoteParticipantsByHabitat.mockReturnValue([]);
}

describe("boardSummaryService", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("computes period average cycle time from completed task timestamps", () => {
    setupSummaryData([
      {
        id: "task-1",
        missionId: "mission-1",
        title: "Cycle A",
        status: "done",
        claimedAt: iso(70),
        completedAt: iso(10),
        priority: "medium",
      },
      {
        id: "task-2",
        missionId: "mission-1",
        title: "Cycle B",
        status: "approved",
        claimedAt: iso(130),
        completedAt: iso(10),
        priority: "medium",
      },
    ]);

    const summary = generateHabitatSummary("habitat-1", { since: "24h", includeDigest: false });

    expect(summary?.recentActivity[0].metrics.avgCycleTimeMinutes).toBe(90);
  });

  it("returns null period average cycle time when no completed task samples exist", () => {
    setupSummaryData([
      {
        id: "task-1",
        missionId: "mission-1",
        title: "Pending",
        status: "pending",
        claimedAt: null,
        completedAt: null,
        priority: "medium",
      },
    ]);

    const summary = generateHabitatSummary("habitat-1", { since: "24h", includeDigest: false });

    expect(summary?.recentActivity[0].metrics.avgCycleTimeMinutes).toBeNull();
  });

  it("renders digest activity metrics truthfully even when an active period has no mission narratives", () => {
    setupSummaryData([]);
    repoMocks.getTaskEventCountsByPeriods.mockReturnValue(
      new Map([
        ["last_7_days", { tasksCompleted: 0, tasksCreated: 0, tasksRejected: 0 }],
        ["earlier_this_month", { tasksCompleted: 3, tasksCreated: 1, tasksRejected: 2 }],
      ]),
    );
    repoMocks.getMissionEventCountsByPeriods.mockReturnValue(
      new Map([
        ["last_7_days", { missionsCompleted: 0, missionsCreated: 0 }],
        ["earlier_this_month", { missionsCompleted: 0, missionsCreated: 1 }],
      ]),
    );

    const summary = generateHabitatSummary("habitat-1", { since: "30d", includeDigest: true });

    expect(repoMocks.getEventsByHabitatId).toHaveBeenCalledWith(
      "habitat-1",
      500,
      0,
      expect.objectContaining({ includeTotal: false }),
    );
    expect(repoMocks.getMissionEventsByHabitatId).toHaveBeenCalledWith(
      "habitat-1",
      500,
      0,
      expect.objectContaining({ includeTotal: false }),
    );
    expect(summary?.recentActivity[1].missionNarratives).toEqual([]);
    expect(summary?.recentActivity[1].metrics).toMatchObject({
      missionsCompleted: 0,
      missionsCreated: 1,
      tasksCompleted: 3,
      tasksCreated: 1,
      tasksRejected: 2,
    });
    expect(summary?.digest).toContain("## Activity: Earlier This Month");
    expect(summary?.digest).toContain("Missions completed: 0 | Tasks completed: 3 | Rejected: 2");
  });

  it("formats space-separated datetime('now') UTC narrative timestamps identically to ISO timestamps on non-UTC hosts", () => {
    vi.stubEnv("TZ", "Asia/Kolkata");
    try {
      const setupWithTimestamp = (ts: string) => {
        setupSummaryData([]);
        repoMocks.getMissionEventsByHabitatId.mockReturnValue({
          events: [
            {
              id: "me-1",
              missionId: "mission-1",
              actorType: "system",
              actorId: "system",
              action: "created",
              fromStatus: null,
              toStatus: null,
              metadata: {},
              timestamp: ts,
            },
          ],
        });
        return generateHabitatSummary("habitat-1", { since: "24h", includeDigest: true })?.digest;
      };

      const isoDigest = setupWithTimestamp("2026-05-27T06:30:00.000Z");
      const spaceDigest = setupWithTimestamp("2026-05-27 06:30:00");
      expect(spaceDigest).toBe(isoDigest);
      expect(spaceDigest).toContain("May 27 12:00");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
