import { afterEach, expect, it, vi } from "vitest";
import { Command } from "commander";
import { SIGNAL_TYPES } from "@orcy/shared";

const mockGet = vi.hoisted(() => vi.fn());
const writeSyncMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  writeSync: writeSyncMock,
}));

vi.mock("../src/client.js", () => ({ api: { get: mockGet } }));
import { registerPulseCommands } from "../src/commands/pulse.js";
afterEach(() => { vi.restoreAllMocks(); mockGet.mockReset().mockResolvedValue({}); });

async function run(args: string[]) {
  const program = new Command().exitOverride();
  registerPulseCommands(program);
  writeSyncMock.mockReset();
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`__exit_${code}`); }) as never);
  vi.spyOn(console, "log").mockImplementation(() => {});
  await program.parseAsync(["node", "orcy", ...args]);
}
const enumeration = `Invalid signal type. Must be one of: ${SIGNAL_TYPES.join(", ")}\n`;

it.each([
  ["pulse", "insights", "list", "h-1", "--type", "nope"],
  ["pulse", "list", "m-1", "--type", "nope"],
  ["pulse", "inbox", "--type", "nope"],
  ["pulse", "insights", "list", "h-1", "--type", ""],
  ["pulse", "list", "m-1", "--type", ""],
  ["pulse", "inbox", "--type", ""],
])("%s %s %s refuses an invalid --type before any request", async (...args: string[]) => {
  await expect(run(args)).rejects.toThrow("__exit_1");
  expect(writeSyncMock).toHaveBeenCalledTimes(1);
  expect(writeSyncMock.mock.calls[0]?.[0]).toBe(2);
  expect(String(writeSyncMock.mock.calls[0]?.[1] ?? "")).toBe(enumeration);
  expect(mockGet).not.toHaveBeenCalled();
});

it("pulse insights list filters by a valid --type", async () => {
  await run(["pulse", "insights", "list", "h-1", "--type", "finding"]);
  expect(mockGet).toHaveBeenCalledTimes(1);
  expect(String(mockGet.mock.calls[0]?.[0] ?? "")).toContain("signalType=finding");
  expect(writeSyncMock).not.toHaveBeenCalled();
});
