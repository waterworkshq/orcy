import { afterEach, expect, it, vi } from "vitest";
import { sprintsApi } from "./sprints.js";

afterEach(() => vi.unstubAllGlobals());

it("sprintsApi list and getActive pass the exact supplied AbortSignal to fetch, or none when omitted", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal;
  await sprintsApi.list("h1", signal);
  await sprintsApi.getActive("h1", signal);
  await sprintsApi.list("h1");
  expect(fetchMock.mock.calls.map((c) => c[1]?.signal)).toEqual([signal, signal, undefined]);
});
