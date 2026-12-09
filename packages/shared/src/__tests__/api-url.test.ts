import { describe, expect, it } from "vitest";
import { normalizeAgentApiUrl } from "../api-url.js";

describe("normalizeAgentApiUrl", () => {
  it("normalizes HTTP(S) origins and preserves reverse-proxy prefixes", () => {
    expect(normalizeAgentApiUrl("http://localhost:4000/")).toBe("http://localhost:4000");
    expect(normalizeAgentApiUrl("https://orcy.example.com/orcy/")).toBe("https://orcy.example.com/orcy");
    expect(normalizeAgentApiUrl("https://orcy.example.com/orcy/app/api/")).toBe("https://orcy.example.com/orcy");
  });

  it("strips single and stacked /app and /api suffixes", () => {
    expect(normalizeAgentApiUrl("https://orcy.example.com/app/")).toBe("https://orcy.example.com");
    expect(normalizeAgentApiUrl("https://orcy.example.com/api/")).toBe("https://orcy.example.com");
    expect(normalizeAgentApiUrl("https://orcy.example.com/app/api/")).toBe("https://orcy.example.com");
    expect(normalizeAgentApiUrl("https://orcy.example.com/api/app/")).toBe("https://orcy.example.com");
  });

  it("rejects non-HTTP(S), malformed, or credential/query/fragment URLs", () => {
    expect(normalizeAgentApiUrl(null)).toBeNull();
    expect(normalizeAgentApiUrl("")).toBeNull();
    expect(normalizeAgentApiUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeAgentApiUrl("https://user:secret@orcy.example.com")).toBeNull();
    expect(normalizeAgentApiUrl("https://orcy.example.com?foo=bar")).toBeNull();
    expect(normalizeAgentApiUrl("https://orcy.example.com#frag")).toBeNull();
  });
});
