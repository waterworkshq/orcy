import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { presenceApi } from "../api/domains/presence.js";
import { usePresence } from "../hooks/usePresence.js";

vi.mock("../api/domains/presence.js", () => ({
  presenceApi: { join: vi.fn(), heartbeat: vi.fn(), leave: vi.fn(), getViewers: vi.fn() },
}));

const join = vi.mocked(presenceApi.join);
const heartbeat = vi.mocked(presenceApi.heartbeat);
const leave = vi.mocked(presenceApi.leave);

async function tick(ms = 30_000) {
  await act(async () => { vi.advanceTimersByTime(ms); });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  join.mockResolvedValue({ success: true });
  heartbeat.mockResolvedValue({ success: true, registered: true });
  leave.mockResolvedValue({ success: true });
});
afterEach(() => vi.useRealTimers());

describe("usePresence recovery", () => {
  it("joins once on a healthy session via the mocked presenceApi replacement", async () => {
    renderHook(() => usePresence("hab-1"));
    expect(join).toHaveBeenCalledTimes(1);
    expect(join.mock.calls[0][0]).toMatchObject({ habitatId: "hab-1" });
    await tick(60_000);
    expect(heartbeat).toHaveBeenCalledTimes(2);
    expect(join).toHaveBeenCalledTimes(1);
  });

  it("rejoins with the same session id when the first join was dropped", async () => {
    join.mockRejectedValueOnce(new Error("dropped"));
    heartbeat.mockResolvedValue({ success: true, registered: false });
    renderHook(() => usePresence("hab-1"));
    const sessionId = join.mock.calls[0][0].sessionId;
    await tick();
    expect(join).toHaveBeenCalledTimes(2);
    expect(join.mock.calls[1][0]).toEqual({ sessionId, habitatId: "hab-1" });
  });

  it("rejoins once when a held session is forgotten, with no second session id", async () => {
    heartbeat.mockResolvedValueOnce({ success: true, registered: true })
      .mockResolvedValue({ success: true, registered: false });
    renderHook(() => usePresence("hab-1"));
    const sessionId = join.mock.calls[0][0].sessionId;
    await tick();
    expect(join).toHaveBeenCalledTimes(1);
    await tick();
    expect(join).toHaveBeenCalledTimes(2);
    expect(new Set(join.mock.calls.map((c) => c[0].sessionId))).toEqual(new Set([sessionId]));
  });

  it("does not join on an answer without registered or a rejected heartbeat", async () => {
    heartbeat.mockResolvedValueOnce({ success: true } as never)
      .mockRejectedValueOnce(new Error("down"));
    renderHook(() => usePresence("hab-1"));
    await tick(60_000);
    expect(join).toHaveBeenCalledTimes(1);
  });

  it("does not join on a heartbeat answer that arrives after unmount", async () => {
    let land!: (v: { success: boolean; registered?: boolean }) => void;
    heartbeat.mockImplementationOnce(() => new Promise((r) => { land = r; }));
    const { unmount } = renderHook(() => usePresence("hab-1"));
    await tick();
    expect(heartbeat).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => { land({ success: true, registered: false }); });
    expect(join).toHaveBeenCalledTimes(1);
  });

  it("sends one more leave when a pending join lands after unmount", async () => {
    let land!: (v: { success: boolean }) => void;
    join.mockImplementationOnce(() => new Promise((r) => { land = r; }));
    const { unmount } = renderHook(() => usePresence("hab-1"));
    const arg = join.mock.calls[0][0];
    unmount();
    expect(leave).toHaveBeenCalledTimes(1);
    await act(async () => { land({ success: true }); });
    expect(leave).toHaveBeenCalledTimes(2);
    expect(leave.mock.calls[1][0]).toEqual(arg);
    await tick();
    expect(join).toHaveBeenCalledTimes(1);
  });

  it("leaves the old Habitat and joins the new one on change", async () => {
    const { rerender } = renderHook(({ id }: { id: string }) => usePresence(id), { initialProps: { id: "hab-1" } });
    const first = join.mock.calls[0][0];
    rerender({ id: "hab-2" });
    expect(leave).toHaveBeenCalledWith(first);
    expect(join).toHaveBeenLastCalledWith({ sessionId: first.sessionId, habitatId: "hab-2" });
  });

  it("sends no leave for a Habitat that is shown again when its older join lands", async () => {
    let land!: (v: { success: boolean }) => void;
    join.mockImplementationOnce(() => new Promise((r) => { land = r; }));
    const { rerender } = renderHook(({ id }: { id: string }) => usePresence(id), { initialProps: { id: "A" } });
    rerender({ id: "B" });
    await act(async () => {});
    rerender({ id: "A" });
    await act(async () => {});
    expect(leave.mock.calls.map((c) => c[0].habitatId)).toEqual(["A", "B"]);
    await act(async () => { land({ success: true }); });
    expect(leave.mock.calls.map((c) => c[0].habitatId)).toEqual(["A", "B"]);
  });

  it("still sends the leave for a Habitat it left when its join was in flight", async () => {
    let land!: (v: { success: boolean }) => void;
    join.mockImplementationOnce(() => new Promise((r) => { land = r; }));
    const { rerender } = renderHook(({ id }: { id: string }) => usePresence(id), { initialProps: { id: "A" } });
    rerender({ id: "B" });
    await act(async () => {});
    expect(leave.mock.calls.map((c) => c[0].habitatId)).toEqual(["A"]);
    await act(async () => { land({ success: true }); });
    expect(leave.mock.calls.map((c) => c[0].habitatId)).toEqual(["A", "A"]);
    expect(leave.mock.calls[1][0]).toEqual({ sessionId: join.mock.calls[0][0].sessionId, habitatId: "A" });
  });
});
