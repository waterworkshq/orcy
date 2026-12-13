// @vitest-environment node
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { request, type APIRequestContext } from "@playwright/test";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { deleteHabitat, login, withHabitat } from "./e2e/helpers.ts";

// Use real Playwright responses and skip only the backoff clock.
vi.mock("node:timers/promises", async (original) => ({
  ...await original<typeof import("node:timers/promises")>(),
  setTimeout: vi.fn().mockResolvedValue(undefined),
}));

let client: APIRequestContext;
const statuses: number[] = [];
const calls: string[] = [];
const server = createServer((req, res) => {
  calls.push(`${req.method} ${req.url}`);
  res.writeHead(statuses.shift() ?? 500, { "Content-Type": "application/json" });
  res.end(JSON.stringify(req.url === "/api/auth/login"
    ? { token: "fixture", user: { id: "user" } }
    : { habitat: { id: "test" }, columns: [] }));
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing HTTP fixture port");
  client = await request.newContext({ baseURL: `http://127.0.0.1:${address.port}` });
});

beforeEach(() => {
  statuses.length = calls.length = 0;
  vi.mocked(delay).mockClear();
});

afterAll(async () => {
  await client.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

it("retries rate-limited logins with backoff and returns the successful receipt", async () => {
  statuses.push(429, 429, 200);
  await expect(login(client)).resolves.toEqual({ token: "fixture", userId: "user" });
  expect(calls).toEqual(Array(3).fill("POST /api/auth/login"));
  expect(vi.mocked(delay).mock.calls).toEqual([[2000], [4000]]);
});

it("retries rate-limited cleanup before accepting a successful delete", async () => {
  statuses.push(429, 204);
  await deleteHabitat(client, "fixture", "test");
  expect(calls).toEqual(Array(2).fill("DELETE /api/habitats/test"));
  expect(vi.mocked(delay).mock.calls).toEqual([[3000]]);
});

it("reports a login refusal immediately without retrying", async () => {
  statuses.push(401, 200);
  await expect(login(client)).rejects.toThrow(/401/);
  expect(calls).toEqual(["POST /api/auth/login"]);
  expect(delay).not.toHaveBeenCalled();
});

it.each(["login", "delete"] as const)("limits %s to five attempts with no final delay", async (action) => {
  statuses.push(429, 429, 429, 429, 429, 200);
  const result = action === "login" ? login(client) : deleteHabitat(client, "fixture", "test");
  await expect(result).rejects.toThrow(/429/);
  expect(calls).toHaveLength(5);
  expect(delay).toHaveBeenCalledTimes(4);
});

it("surfaces a cleanup error after a successful scenario without retrying a 500", async () => {
  statuses.push(201, 500);
  await expect(withHabitat("fixture", client, "test", async () => {})).rejects.toThrow(/500/);
  expect(calls).toEqual(["POST /api/habitats", "DELETE /api/habitats/test"]);
  expect(delay).not.toHaveBeenCalled();
});

it("preserves the original scenario failure if cleanup also fails", async () => {
  statuses.push(201, 500);
  const original = new Error("scenario failed");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await expect(withHabitat("fixture", client, "test", async () => { throw original; }))
      .rejects.toBe(original);
    expect(calls).toEqual(["POST /api/habitats", "DELETE /api/habitats/test"]);
    expect(warn).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
  }
});
