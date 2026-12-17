import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ALL_TOOLS } from "../../tools/index.js";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
describe("installer-injected block names only served MCP tools", () => {
  it("every orcy_* token (bold or prose) in the injector's MCP section is in ALL_TOOLS", () => {
    const source = readFileSync(path.join(REPO_ROOT, "packages/installer/src/markdown-injector.ts"), "utf8");
    const section = source.slice(source.indexOf("if (mcpExists)"), source.indexOf("if (cliExists"));
    const named = [...new Set([...section.matchAll(/\b(orcy_[A-Za-z0-9_]+)\b/g)].map((m) => m[1]))];
    expect(named.length).toBeGreaterThan(0);
    const served = new Set(ALL_TOOLS.map((t) => t.name));
    expect(named.filter((n) => !served.has(n)), "block names tools the server does not serve").toEqual([]);
  });
});
