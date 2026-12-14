import { describe, expect, it, vi } from "vitest";
import { getOrcyConfig } from "@orcy/shared";

vi.mock("@orcy/shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@orcy/shared")>()),
  getOrcyConfig: vi.fn(() => ({ agentId: "a", apiUrl: "http://localhost:0", apiKey: "k", orcyHome: "/tmp/o" })),
}));

import { humanBaseUrl } from "../src/human-session.js";

describe("humanBaseUrl", () => {
  it.each([
    ["http://localhost:4000/", "http://localhost:4000"],
    ["http://127.0.0.1:4000", "http://127.0.0.1:4000"],
    ["http://[::1]:4000/api/", "http://[::1]:4000/api"],
    ["http://127.0.0.2:4000", undefined],
    ["http://localhost.:4000", undefined],
    ["http://0.0.0.0:4000", undefined],
    ["http://orcy.example.com:4000", undefined],
    ["https://127.0.0.2:4000", "https://127.0.0.2:4000"],
    ["https://orcy.example.com:4000", "https://orcy.example.com:4000"],
    ["https://user:secret@localhost:4000", undefined],
    ["http://localhost:4000?x=1", undefined],
    ["http://localhost:4000#frag", undefined],
  ] as const)("checks %s", (apiUrl, expected) => {
    vi.mocked(getOrcyConfig).mockReturnValue({ agentId: "a", apiUrl, apiKey: "k", orcyHome: "/tmp/o" });
    if (expected === undefined) {
      expect(humanBaseUrl).toThrow("Use HTTPS or loopback HTTP for ORCY_API_URL, without credentials, a query, or a fragment.");
    } else {
      expect(humanBaseUrl()).toBe(expected);
    }
  });
});
