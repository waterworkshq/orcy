import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHabitatStore } from "../store/habitatStore.js";
import type { SSEEvent } from "../types/index.js";
import { useSSENotifications } from "./useSSENotifications.js";

const { info, success } = vi.hoisted(() => ({ info: vi.fn(), success: vi.fn() }));
vi.mock("../lib/toast.js", () => ({ notify: { info, success, warning: vi.fn(), error: vi.fn() } }));

function mention(commentId: string, mentionedId = "user-a", habitatId = "habitat-a"): SSEEvent {
  return { type: "task.mentioned", data: { taskId: "task-1", commentId, authorType: "human", authorId: "author-a", mentionedType: "human", mentionedId, mentionedName: mentionedId, habitatId, commentContent: "mention body" } };
}

function emit(event: SSEEvent) {
  act(() => useHabitatStore.getState().handleSSEEvent(event));
}

beforeEach(() => {
  localStorage.setItem("orcy_token", `x.${btoa(JSON.stringify({ sub: "user-a" }))}.x`);
  useHabitatStore.setState({ recentSSEEvents: [], notifications: [] });
  vi.clearAllMocks();
});
afterEach(() => { cleanup(); localStorage.clear(); });

describe("live SSE notifications", () => {
  it("processes two eligible occurrences after the buffer reaches capacity", () => {
    renderHook(() => useSSENotifications());
    for (let i = 0; i < 100; i++) emit({ type: "task.completed", data: { taskId: `fill-${i}` } });
    expect(useHabitatStore.getState().recentSSEEvents).toHaveLength(100);
    emit(mention("comment-1"));
    emit(mention("comment-2"));
    expect(info).toHaveBeenCalledTimes(2);
    expect(useHabitatStore.getState().recentSSEEvents).toHaveLength(100);
    emit({ type: "task.completed", data: { taskId: "post-cap" } });
    expect(success).toHaveBeenCalledTimes(101);
    expect(useHabitatStore.getState().notifications[0]?.taskId).toBe("post-cap");
  });

  it("does not let another recipient suppress a distinct mention on the same task", () => {
    renderHook(() => useSSENotifications());
    emit(mention("other-comment", "user-b"));
    expect(info).not.toHaveBeenCalled();
    emit(mention("my-comment"));
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("deduplicates a replay but scopes identities to the recipient and Habitat", () => {
    renderHook(() => useSSENotifications());
    emit(mention("comment-1"));
    emit(mention("comment-1"));
    expect(info).toHaveBeenCalledTimes(1);
    emit(mention("comment-1", "user-a", "habitat-b"));
    expect(info).toHaveBeenCalledTimes(2);
    localStorage.setItem("orcy_token", `x.${btoa(JSON.stringify({ sub: "user-b" }))}.x`);
    emit(mention("comment-1", "user-b"));
    expect(info).toHaveBeenCalledTimes(3);
    emit(mention("comment-2", "user-a"));
    expect(info).toHaveBeenCalledTimes(3);
  });

  it("delivers repeated lifecycle events to the bell and toast without an occurrence ID", () => {
    renderHook(() => useSSENotifications());
    emit({ type: "task.completed", data: { taskId: "task-1" } });
    emit({ type: "task.completed", data: { taskId: "task-1" } });
    expect(success).toHaveBeenCalledTimes(2);
    expect(useHabitatStore.getState().notifications).toHaveLength(2);
  });
});
