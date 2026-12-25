import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  applySSEEphemeralUpdate,
  getSSENotification,
  projectSSEServerEvent,
} from "./registry.js";
import { queryKeys } from "../lib/queryKeys.js";
import type { ServerProjectionContext, SSEStoreState, SSEEventType } from "./types.js";
import type {
  SSEEvent,
  Mission,
  MissionWithProgress,
  Column,
  PublicHabitat,
} from "../types/index.js";

function makeState(overrides: Partial<SSEStoreState> = {}): SSEStoreState {
  return {
    presence: [],
    wipAlerts: {},
    selectedMissionIds: [],
    selectedMissionId: null,
    recentSSEEvents: [],
    ...overrides,
  } as SSEStoreState;
}

const baseMission = (overrides: Partial<Mission> = {}): Mission => ({
  id: "m1",
  habitatId: "h1",
  columnId: "col-1",
  title: "M",
  description: "",
  acceptanceCriteria: "",
  priority: "medium",
  labels: [],
  status: "not_started",
  displayOrder: 0,
  dependsOn: [],
  blocks: [],
  dueAt: null,
  slaMinutes: null,
  slaDeadlineAt: null,
  createdBy: "u",
  createdAt: "",
  updatedAt: "",
  version: 1,
  actualMinutes: null,
  plannedMinutes: null,
  planningAccuracy: null,
  completedAt: null,
  isArchived: false,
  sprintId: null,
  releaseGateType: null,
  releaseGateVersion: null,
  releaseDeadlineType: null,
  releaseDeadlineVersion: null,
  ...overrides,
});

const withProgress = (m: Mission): MissionWithProgress => ({
  ...m,
  progress: {
    total: 4,
    pending: 2,
    claimed: 0,
    inProgress: 1,
    submitted: 0,
    approved: 0,
    done: 1,
    failed: 0,
    rejected: 0,
    percentage: 25,
  },
});

const col = (id: string, order: number): Column => ({
  id,
  name: id,
  order,
  habitatId: "h1",
  wipLimit: null,
  autoAdvance: false,
  requiresClaim: false,
  nextColumnId: null,
  isTerminal: false,
});

function qcWithDetail(missions: MissionWithProgress[] = [], columns: Column[] = [col("col-1", 0)]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const habitat: PublicHabitat = {
    id: "h1",
    name: "H",
    description: "",
    teamId: null,
    ownerUserId: null,
    carryOverPolicy: "backlog",
    retrySettings: null,
    anomalySettings: null,
    autoAssignSettings: null,
    codeReviewSettings: null,
    ciCdSettings: null,
    gitWorktreeSettings: null,
    prioritizationSettings: null,
    remoteGovernanceSettings: null,
    automationSettings: null,
    wikiSettings: null,
    triageSettings: null,
    releaseSettings: null,
    roadmapSettings: null,
    lifecycleSettings: null,
    eventRetentionDays: null,
    createdAt: "",
    updatedAt: "",
  };
  qc.setQueryData(queryKeys.habitats.detail("h1"), { habitat, columns, missions });
  return qc;
}

function ctx(
  event: SSEEvent,
  qc: QueryClient,
  overrides: Partial<ServerProjectionContext> = {},
): ServerProjectionContext {
  return {
    event,
    queryClient: qc,
    subscriptionHabitatId: "h1",
    routeHabitatId: "h1",
    isActive: () => true,
    navigateHome: vi.fn(),
    ...overrides,
  };
}

function detailData(qc: QueryClient) {
  return qc.getQueryData<{
    habitat: PublicHabitat;
    columns: Column[];
    missions: MissionWithProgress[];
  }>(queryKeys.habitats.detail("h1"));
}

describe("realtime projector — event-by-representation matrix", () => {
  it("mission.updated ordinary: guarded merge preserves cached progress, rejects older version, invalidates", async () => {
    const qc = qcWithDetail([withProgress(baseMission({ version: 5 }))]);
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const event: SSEEvent = {
      type: "mission.updated",
      data: baseMission({ version: 6, title: "Newer" }),
    };

    await projectSSEServerEvent(event, ctx(event, qc));

    const patched = detailData(qc)!.missions.find((m) => m.id === "m1")!;
    expect(patched.title).toBe("Newer");
    expect(patched.version).toBe(6);
    expect(patched.progress.percentage).toBe(25);
    expect(invalidateSpy).toHaveBeenCalled();
  });

  it("mission.updated rejects an older version (does not regress cached data)", async () => {
    const qc = qcWithDetail([withProgress(baseMission({ version: 5, title: "Current" }))]);
    const event: SSEEvent = {
      type: "mission.updated",
      data: baseMission({ version: 2, title: "Stale" }),
    };

    await projectSSEServerEvent(event, ctx(event, qc));

    const patched = detailData(qc)!.missions.find((m) => m.id === "m1")!;
    expect(patched.version).toBe(5);
    expect(patched.title).toBe("Current");
  });

  it("mission.updated archive: removes from active detail, resets archived, invalidates", async () => {
    const qc = qcWithDetail([withProgress(baseMission({ id: "m1", version: 3 }))]);
    const resetSpy = vi.spyOn(qc, "resetQueries");
    const event: SSEEvent = {
      type: "mission.updated",
      data: baseMission({ id: "m1", version: 4, isArchived: true }),
    };

    await projectSSEServerEvent(event, ctx(event, qc));

    expect(detailData(qc)!.missions.some((m) => m.id === "m1")).toBe(false);
    expect(resetSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: expect.arrayContaining(["archived"]) }),
    );
  });

  it("mission.updated unarchive: does not fabricate progress, invalidates + resets archived", async () => {
    const qc = qcWithDetail([]);
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const resetSpy = vi.spyOn(qc, "resetQueries");
    const event: SSEEvent = {
      type: "mission.updated",
      data: baseMission({ id: "m-absent", version: 2, isArchived: false }),
    };

    await projectSSEServerEvent(event, ctx(event, qc));

    expect(detailData(qc)!.missions.some((m) => m.id === "m-absent")).toBe(false);
    expect(resetSpy).toHaveBeenCalled();
    expect(invalidateSpy).toHaveBeenCalled();
  });

  it("mission.created: does not insert (lacks derived progress), invalidates", async () => {
    const qc = qcWithDetail([]);
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const event: SSEEvent = { type: "mission.created", data: baseMission({ id: "m-new" }) };

    await projectSSEServerEvent(event, ctx(event, qc));

    expect(detailData(qc)!.missions.some((m) => m.id === "m-new")).toBe(false);
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeys.habitats.detail("h1") }),
    );
  });

  it("mission.deleted: removes by id, resets archived, invalidates", async () => {
    const qc = qcWithDetail([withProgress(baseMission({ id: "m1", version: 3 }))]);
    const resetSpy = vi.spyOn(qc, "resetQueries");
    const event: SSEEvent = { type: "mission.deleted", data: { missionId: "m1" } };

    await projectSSEServerEvent(event, ctx(event, qc));

    expect(detailData(qc)!.missions.some((m) => m.id === "m1")).toBe(false);
    expect(resetSpy).toHaveBeenCalled();
  });

  it("mission.moved partial payload: no speculative move, invalidates", async () => {
    const qc = qcWithDetail([
      withProgress(baseMission({ id: "m1", columnId: "col-1", version: 1 })),
    ]);
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const event: SSEEvent = {
      type: "mission.moved",
      data: { missionId: "m1", fromColumnId: "col-1", toColumnId: "col-2", eventId: "evt-1" },
    };

    await projectSSEServerEvent(event, ctx(event, qc));

    expect(detailData(qc)!.missions[0].columnId).toBe("col-1");
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeys.habitats.detail("h1") }),
    );
  });

  it("task lifecycle invalidates Mission/Task/Habitat detail (progress may change)", async () => {
    const qc = qcWithDetail();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const event: SSEEvent = {
      type: "task.completed",
      data: { taskId: "t1" },
    };

    await projectSSEServerEvent(event, ctx(event, qc));

    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeys.tasks.detail("t1") }),
    );
    // The habitat-scope pair is window-coalesced (burst protection) — await
    // the trailing flush instead of asserting it synchronously.
    await vi.waitFor(() => {
      expect(invalidateSpy).toHaveBeenCalledWith(
        expect.objectContaining({ queryKey: queryKeys.habitats.detail("h1") }),
      );
    });
  });

  it("column.updated invalidates habitat detail (no speculative single-column patch)", async () => {
    const qc = qcWithDetail();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const event: SSEEvent = { type: "column.updated", data: col("col-1", 0) };

    await projectSSEServerEvent(event, ctx(event, qc));

    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeys.habitats.detail("h1") }),
    );
  });
});

describe("realtime projector — cancel-before-patch race proof", () => {
  it("cancels the affected in-flight HTTP query before patching", async () => {
    const qc = qcWithDetail([withProgress(baseMission({ version: 1 }))]);
    const cancelSpy = vi.spyOn(qc, "cancelQueries").mockResolvedValue(undefined);
    const event: SSEEvent = {
      type: "mission.updated",
      data: baseMission({ version: 2, title: "v2" }),
    };

    await projectSSEServerEvent(event, ctx(event, qc));

    expect(cancelSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeys.habitats.detail("h1") }),
    );
    const patched = detailData(qc)!.missions[0];
    expect(patched.version).toBe(2);
  });

  it("older HTTP resolve cannot replace the newer event patch (cancel happened first)", async () => {
    const qc = qcWithDetail([withProgress(baseMission({ version: 1 }))]);
    const queryKey = queryKeys.habitats.detail("h1");
    const initialDetail = detailData(qc)!;
    const olderDetail = {
      ...initialDetail,
      missions: [withProgress(baseMission({ version: 2, title: "http-v2" }))],
    };
    const response = Promise.withResolvers<typeof olderDetail>();
    const onAbort = vi.fn();
    const fetchOutcome = qc.fetchQuery({
      queryKey,
      queryFn: ({ signal }) => {
        signal.addEventListener("abort", onAbort, { once: true });
        // Let the response finish even after abort to exercise a late result.
        return response.promise;
      },
    }).catch((error: unknown) => error);
    const cancelSpy = vi.spyOn(qc, "cancelQueries");
    const patchSpy = vi.spyOn(qc, "setQueryData");
    const event: SSEEvent = {
      type: "mission.updated",
      data: baseMission({ version: 5, title: "event-v5" }),
    };

    try {
      expect(qc.getQueryState(queryKey)?.fetchStatus).toBe("fetching");
      await projectSSEServerEvent(event, ctx(event, qc));
    } finally {
      response.resolve(olderDetail);
    }

    const outcome = await fetchOutcome;
    expect(cancelSpy).toHaveBeenCalledWith({ queryKey });
    expect(onAbort).toHaveBeenCalledOnce();
    expect(onAbort).toHaveBeenCalledBefore(patchSpy);
    expect(outcome).toBe(initialDetail);
    expect(detailData(qc)!.missions[0].version).toBe(5);
    expect(detailData(qc)!.missions[0].title).toBe("event-v5");
  });

  it("a stale generation performs no patch after the await", async () => {
    const qc = qcWithDetail([withProgress(baseMission({ version: 1, title: "original" }))]);
    vi.spyOn(qc, "cancelQueries").mockResolvedValue(undefined);
    const event: SSEEvent = {
      type: "mission.updated",
      data: baseMission({ version: 9, title: "stale-gen" }),
    };

    await projectSSEServerEvent(event, ctx(event, qc, { isActive: () => false }));

    expect(detailData(qc)!.missions[0].version).toBe(1);
    expect(detailData(qc)!.missions[0].title).toBe("original");
  });
});

describe("realtime projector — habitat.deleted route safety", () => {
  it("removes cache regardless of route, navigates only when route matches", async () => {
    const qc = qcWithDetail();
    const removeSpy = vi.spyOn(qc, "removeQueries");
    const navigateHome = vi.fn();
    const event: SSEEvent = { type: "habitat.deleted", data: { habitatId: "h1" } };

    await projectSSEServerEvent(event, ctx(event, qc, { routeHabitatId: "h1", navigateHome }));

    expect(removeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeys.habitats.detail("h1") }),
    );
    expect(navigateHome).toHaveBeenCalled();
  });

  it("removes cache but does NOT navigate when route has moved to another habitat", async () => {
    const qc = qcWithDetail();
    const navigateHome = vi.fn();
    const event: SSEEvent = { type: "habitat.deleted", data: { habitatId: "h1" } };

    await projectSSEServerEvent(
      event,
      ctx(event, qc, { subscriptionHabitatId: "h1", routeHabitatId: "h2", navigateHome }),
    );

    expect(qc.getQueryData(queryKeys.habitats.detail("h1"))).toBeUndefined();
    expect(navigateHome).not.toHaveBeenCalled();
  });
});

describe("realtime projector — presence and WIP stay ephemeral", () => {
  it("presence.joined writes only to ephemeral state, never server Queries", () => {
    const state = makeState({ presence: [] });
    const set = vi.fn();
    const event: SSEEvent = {
      type: "presence.joined",
      data: { habitatId: "h1", presence: { sessionId: "s1", userId: "u1", joinedAt: "" } as never },
    };

    applySSEEphemeralUpdate(event, state, set);

    expect(set).toHaveBeenCalledWith({ presence: [expect.any(Object)] });
  });

  it("column.wip_limit_reached writes only to ephemeral wipAlerts", () => {
    const state = makeState({ wipAlerts: {} });
    const set = vi.fn();
    const event: SSEEvent = {
      type: "column.wip_limit_reached",
      data: { columnId: "col-1", limit: 3 },
    };

    applySSEEphemeralUpdate(event, state, set);

    expect(set).toHaveBeenCalledWith({
      wipAlerts: { "col-1": expect.objectContaining({ limit: 3 }) },
    });
  });

  it("mission.updated performs no Zustand write (server projection only)", () => {
    const state = makeState();
    const set = vi.fn();
    const event: SSEEvent = {
      type: "mission.updated",
      data: baseMission(),
    };

    applySSEEphemeralUpdate(event, state, set);

    expect(set).not.toHaveBeenCalled();
  });
});

describe("M5 — version-guarded archive removal (real QueryClient)", () => {
  it("a delayed archive (older version) does NOT remove a newer active entry reinstalled by unarchive", async () => {
    // Unarchive refetch reinstalled v5 into the active collection. A delayed
    // archive event carrying v4 must not evict the newer active entry.
    const qc = qcWithDetail([withProgress(baseMission({ id: "m1", version: 5 }))]);
    const event: SSEEvent = {
      type: "mission.updated",
      data: baseMission({ id: "m1", version: 4, isArchived: true }),
    };

    await projectSSEServerEvent(event, ctx(event, qc));

    const missions = detailData(qc)!.missions;
    expect(missions.some((m) => m.id === "m1")).toBe(true);
    expect(missions.find((m) => m.id === "m1")!.version).toBe(5);
  });

  it("a current archive (newer-or-equal version) DOES remove the active entry", async () => {
    const qc = qcWithDetail([withProgress(baseMission({ id: "m1", version: 4 }))]);
    const event: SSEEvent = {
      type: "mission.updated",
      data: baseMission({ id: "m1", version: 6, isArchived: true }),
    };

    await projectSSEServerEvent(event, ctx(event, qc));

    expect(detailData(qc)!.missions.some((m) => m.id === "m1")).toBe(false);
  });

  it("equal version archive removes (cached.version <= archived.version)", async () => {
    const qc = qcWithDetail([withProgress(baseMission({ id: "m1", version: 4 }))]);
    const event: SSEEvent = {
      type: "mission.updated",
      data: baseMission({ id: "m1", version: 4, isArchived: true }),
    };

    await projectSSEServerEvent(event, ctx(event, qc));

    expect(detailData(qc)!.missions.some((m) => m.id === "m1")).toBe(false);
  });
});

describe("M6 — canonical events-infinite reset ownership (real QueryClient)", () => {
  function seedInfinite(qc: QueryClient) {
    const infiniteKey = queryKeys.habitats.eventsInfinite("h1", undefined, 50);
    // Seed cached activity data so we can observe a reset clearing it. An
    // invalidate would leave the stale data in place (refetch in background);
    // only a reset clears it synchronously.
    qc.setQueryData(infiniteKey, {
      pages: [{ events: [{ id: "e1" } as never], total: 1 }],
      pageParams: [0],
    });
    return infiniteKey;
  }

  // Sole-emission events: the backend emits NO co-emitted task.updated, so the
  // specific SSE itself owns the activity-feed reset. Each writes a habitat
  // event row (transition-emitter createEvent / comment activity).
  const soleEmission: { type: SSEEventType; data: unknown }[] = [
    { type: "task.created", data: { id: "t1", missionId: "m1" } },
    { type: "task.retry_scheduled", data: { taskId: "t1", nextRetryAt: "", retryCount: 0 } },
    { type: "task.commented", data: { taskId: "t1", comment: { id: "c1" } } },
  ];

  it.each(soleEmission)(
    "sole-emission $type owns the eventsInfinite reset",
    async ({ type, data }) => {
      const qc = qcWithDetail();
      const infiniteKey = seedInfinite(qc);
      const event = { type, data } as SSEEvent;
      await projectSSEServerEvent(event, ctx(event, qc));
      expect(qc.getQueryData(infiniteKey)).toBeUndefined();
    },
  );

  // Specific lifecycle SSEs do NOT reset — the backend co-emits task.updated
  // for these transitions, and task.updated owns the reset (avoids N3
  // double-reset). The specific SSE still invalidates task/mission detail.
  const pairedSpecific: { type: SSEEventType; data: unknown }[] = [
    { type: "task.completed", data: { taskId: "t1" } },
    { type: "task.claimed", data: { taskId: "t1", agentId: "a1" } },
    { type: "task.submitted", data: { taskId: "t1", agentId: "a1" } },
    { type: "task.failed", data: { taskId: "t1", reason: "" } },
    { type: "task.delegated", data: { taskId: "t1", fromAgentId: "", toAgentId: "" } },
    { type: "task.retry_executed", data: { taskId: "t1", retryCount: 0 } },
    { type: "task.escalated", data: { taskId: "t1", retryCount: 0, reason: "" } },
  ];

  it.each(pairedSpecific)(
    "specific $type does NOT reset eventsInfinite (task.updated owns it)",
    async ({ type, data }) => {
      const qc = qcWithDetail();
      const infiniteKey = seedInfinite(qc);
      const event = { type, data } as SSEEvent;
      await projectSSEServerEvent(event, ctx(event, qc));
      // Specific event does not reset — cached activity survives until the
      // co-emitted task.updated resets it.
      expect(qc.getQueryData(infiniteKey)).toBeDefined();
    },
  );

  it("task.updated (canonical co-emission) resets eventsInfinite", async () => {
    const qc = qcWithDetail();
    const infiniteKey = seedInfinite(qc);
    const event = {
      type: "task.updated",
      data: { id: "t1", missionId: "m1" },
    } as unknown as SSEEvent;
    await projectSSEServerEvent(event, ctx(event, qc));
    expect(qc.getQueryData(infiniteKey)).toBeUndefined();
  });

  it("invalidateHabitatRepresentations resets the eventsInfinite family", async () => {
    const { invalidateHabitatRepresentations } = await import("../lib/habitatMutations.js");
    const qc = qcWithDetail();
    const infiniteKey = seedInfinite(qc);
    invalidateHabitatRepresentations(qc, "h1");
    expect(qc.getQueryData(infiniteKey)).toBeUndefined();
  });
});

describe("N3 — a transition's specific SSE + task.updated reset eventsInfinite exactly once", () => {
  it("projects task.completed + task.updated with a single eventsInfinite reset", async () => {
    const qc = qcWithDetail();
    const resetSpy = vi.spyOn(qc, "resetQueries");

    // Backend emits BOTH a specific SSE AND task.updated for one transition.
    const specific = { type: "task.completed", data: { taskId: "t1" } } as SSEEvent;
    const updated = {
      type: "task.updated",
      data: { id: "t1", missionId: "m1" },
    } as unknown as SSEEvent;
    await projectSSEServerEvent(specific, ctx(specific, qc));
    await projectSSEServerEvent(updated, ctx(updated, qc));

    const eventsResets = resetSpy.mock.calls.filter(
      (call) =>
        Array.isArray((call[0] as { queryKey?: unknown })?.queryKey) &&
        (call[0] as { queryKey: unknown[] }).queryKey.includes("eventsInfinite"),
    );
    // Exactly one reset per transition — not two (the N3 double-reset defect).
    expect(eventsResets).toHaveLength(1);
  });
});

describe("M7 — review_completed refreshes reviewers (real QueryClient)", () => {
  it("task.review_completed invalidates tasks.reviewers, matching review_assigned", async () => {
    const qc = qcWithDetail();
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");
    const event: SSEEvent = {
      type: "task.review_completed",
      data: { taskId: "t1", reviewerId: "u1", status: "approved" },
    };

    await projectSSEServerEvent(event, ctx(event, qc));

    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: queryKeys.tasks.reviewers("t1") }),
    );
  });
});

describe("M8 — Task comment events refresh the event Task's comment lists only (real QueryClient)", () => {
  const commentEvents: { type: SSEEventType; data: unknown }[] = [
    { type: "task.commented", data: { taskId: "t1", comment: { id: "c1" } } },
    { type: "task.comment_deleted", data: { taskId: "t1", commentId: "c1" } },
  ];

  function seedCommentLists(qc: QueryClient) {
    for (const taskId of ["t1", "t2"]) {
      qc.setQueryData(queryKeys.tasks.comments(taskId), { comments: [], total: 0 });
      qc.setQueryData(queryKeys.comments.list(taskId), { comments: [], total: 0 });
    }
  }

  it.each(commentEvents)(
    "$type invalidates the Task detail and Mission panel comment lists of its own Task alone",
    async ({ type, data }) => {
      const qc = qcWithDetail();
      seedCommentLists(qc);
      const event = { type, data } as SSEEvent;

      await projectSSEServerEvent(event, ctx(event, qc));

      expect(qc.getQueryState(queryKeys.tasks.comments("t1"))?.isInvalidated).toBe(true);
      expect(qc.getQueryState(queryKeys.comments.list("t1"))?.isInvalidated).toBe(true);
      expect(qc.getQueryState(queryKeys.tasks.comments("t2"))?.isInvalidated).toBe(false);
      expect(qc.getQueryState(queryKeys.comments.list("t2"))?.isInvalidated).toBe(false);
    },
  );

  it("task.mentioned keeps its recipient toast and leaves every comment list untouched", async () => {
    const qc = qcWithDetail();
    seedCommentLists(qc);
    const event: SSEEvent = {
      type: "task.mentioned",
      data: {
        taskId: "t1",
        commentId: "c1",
        authorType: "human",
        authorId: "a1",
        mentionedType: "human",
        mentionedId: "u1",
        mentionedName: "Ada",
        habitatId: "h1",
        commentContent: "Ada mentioned you",
      },
    };

    expect(getSSENotification(event, makeState(), "u2")).toBeNull();
    expect(getSSENotification(event, makeState(), "u1")?.toast?.message).toBe(
      'You were mentioned on "Task t1"',
    );


    await projectSSEServerEvent(event, ctx(event, qc));

    for (const taskId of ["t1", "t2"]) {
      expect(qc.getQueryState(queryKeys.tasks.comments(taskId))?.isInvalidated).toBe(false);
      expect(qc.getQueryState(queryKeys.comments.list(taskId))?.isInvalidated).toBe(false);
    }
  });
});
