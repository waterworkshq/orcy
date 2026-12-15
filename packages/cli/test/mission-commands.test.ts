import { afterEach, expect, it, vi } from "vitest";
import { Command } from "commander";

const mockGet = vi.hoisted(() => vi.fn());
const writeSyncMock = vi.hoisted(() => vi.fn());

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  writeSync: writeSyncMock,
}));

vi.mock("../src/client.js", () => ({ api: { get: mockGet } }));
import { registerMissionCommands } from "../src/commands/mission.js";

afterEach(() => vi.restoreAllMocks());

it.each(["-1", "1.5", "9007199254740992"])("mission list refuses --offset %s before any request", async (offset) => {
  const program = new Command().exitOverride();
  registerMissionCommands(program);
  writeSyncMock.mockReset();
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => { throw new Error(`__exit_${code}`); }) as never);
  await expect(program.parseAsync(["node", "orcy", "mission", "list", "h-1", "--offset", offset])).rejects.toThrow("__exit_1");
  expect(writeSyncMock).toHaveBeenCalledTimes(1);
  expect(writeSyncMock.mock.calls[0]?.[0]).toBe(2);
  expect(String(writeSyncMock.mock.calls[0]?.[1] ?? "").replace(/\n$/, "")).toBe("--offset must be a whole number between 0 and 9007199254740991.");
  expect(mockGet).not.toHaveBeenCalled();
});
