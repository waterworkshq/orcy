import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockPost = vi.hoisted(() => vi.fn());

vi.mock("../src/client.js", () => ({
  api: {
    get: vi.fn(),
    post: mockPost,
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
  },
}));

vi.mock("@orcy/shared", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@orcy/shared")>();
  return {
    ...actual,
    getOrcyConfig: () => ({ agentId: "agent-1", apiUrl: "http://localhost:0", apiKey: "test-key" }),
  };
});

import { Command } from "commander";
import { api } from "../src/client.js";
import { registerSubscriptionCommands } from "../src/commands/subscription.js";

function createProgram() {
  const program = new Command();
  program.exitOverride();
  registerSubscriptionCommands(program);
  return program;
}

describe("subscription commands without served endpoints", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockPost.mockReset();
    mockPost.mockRejectedValue(new Error("API 404: Not Found"));
    vi.mocked(api.get).mockReset();
    vi.mocked(api.put).mockReset();
    vi.mocked(api.patch).mockReset();
    vi.mocked(api.delete).mockReset();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`__exit_${code}`);
    }) as typeof process.exit);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["subscribe", "unsubscribe"])(
    "%s makes no request, prints one diagnostic line naming the served stream, and exits 1",
    async (verb) => {
      const program = createProgram();

      await expect(
        program.parseAsync(["node", "orcy", "subscription", verb, "habitat-1"]),
      ).rejects.toThrow("__exit_1");

      expect(mockPost).not.toHaveBeenCalled();
      expect(api.get).not.toHaveBeenCalled();
      expect(api.put).not.toHaveBeenCalled();
      expect(api.patch).not.toHaveBeenCalled();
      expect(api.delete).not.toHaveBeenCalled();
      expect(exitSpy).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(1);

      expect(errorSpy).toHaveBeenCalledTimes(1);
      const line = String(errorSpy.mock.calls[0]?.[0] ?? "");
      expect(line).not.toContain("\n");
      expect(line).toContain("does not toggle subscriptions over HTTP");
      expect(line).toContain("GET /sse/habitats/:id/stream");
      expect(line).toContain("orcy-cli-usage");
    },
  );

  it("keeps both commands registered", () => {
    const program = createProgram();
    const sub = program.commands.find((c) => c.name() === "subscription");
    expect(sub?.commands.map((c) => c.name()).sort()).toEqual(["subscribe", "unsubscribe"]);
  });
});
