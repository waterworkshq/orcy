import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { WikiClient } from "../../api/interfaces.js";
import { WIKI_ACTIONS, WIKI_DISPATCH_HANDLER, WIKI_DISPATCH_TOOL } from "../../tools/wiki-dispatch.js";

// Wiki example contract guard for the installed MCP usage skill (#458).
//
// The installed guide's `orcy_wiki` example block is executable guidance: an
// agent copies those exact calls. Unlike dispatchDocsConsistency (which checks
// that documented action names exist), this asserts each documented example
// supplies the fields its live handler requires, and drives the sample through
// the REAL dispatcher with a synthetic recording client to prove the call
// reaches the expected client method. The client is inert — it records and
// returns placeholder data, never performing a write.
//
// The root skill (docs/SKILL.md) lists the Wiki actions without duplicating
// the usage block; its listing is asserted against the live action registry.

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "..",
);

const INSTALLED_SKILL = "packages/installer/skills/orcy-mcp-usage/SKILL.md";
const ROOT_SKILL = "docs/SKILL.md";

const LIVE_ACTIONS =
  (
    WIKI_DISPATCH_TOOL.inputSchema as unknown as {
      properties: { action: { enum?: string[] } };
    }
  ).properties.action.enum ?? [];

type DocExample = { line: number; block: string; args: Record<string, unknown> };

/**
 * Parses the guide's pseudo-JS argument object. The examples use JSON-shaped
 * literals plus two doc conventions: a bare `...` value and an `[...]` tag
 * list. Both are replaced with safe placeholders before parsing; nothing else
 * is evaluated, so no sample value can escape into a real call.
 */
function parseArgs(block: string): Record<string, unknown> {
  const inner = block.slice(block.indexOf("({") + 2, block.lastIndexOf("})")).trim();
  const normalized = inner
    .replace(/:\s*\.\.\.(?=\s*[,}])/g, ': "sample"')
    .replace(/\[\.\.\.\]/g, '["sample"]');
  const object = `{${normalized}}`.replace(
    /([{,]\s*)([A-Za-z_$][\w$]*)(\s*:)/g,
    '$1"$2"$3',
  );
  return JSON.parse(object) as Record<string, unknown>;
}

/** Extracts every single-line `orcy_wiki({...})` example from a surface. */
function extractExamples(text: string): DocExample[] {
  const examples: DocExample[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    const match = line.match(/orcy_wiki\(\{.*\}\)/);
    if (!match) continue;
    examples.push({ line: index + 1, block: match[0], args: parseArgs(match[0]) });
  }
  return examples;
}

type Call = { method: string; args: unknown[] };

/** Synthetic client: records the dispatched call and returns harmless data. */
function recordingClient(calls: Call[]): WikiClient {
  const record =
    (method: string) =>
    async (...args: unknown[]) => {
      calls.push({ method, args });
      return {};
    };
  return {
    listWikiPages: record("listWikiPages"),
    getWikiPage: record("getWikiPage"),
    createWikiPage: record("createWikiPage"),
    updateWikiPageMetadata: record("updateWikiPageMetadata"),
    deleteWikiPage: record("deleteWikiPage"),
    listWikiVersions: record("listWikiVersions"),
    getWikiVersion: record("getWikiVersion"),
    saveWikiVersion: record("saveWikiVersion"),
    restoreWikiVersion: record("restoreWikiVersion"),
    listWikiLinks: record("listWikiLinks"),
    addWikiPageLink: record("addWikiPageLink"),
    removeWikiPageLink: record("removeWikiPageLink"),
    searchWiki: record("searchWiki"),
    markNoUpdateNeeded: record("markNoUpdateNeeded"),
    getAuthoringContextForEdit: record("getAuthoringContextForEdit"),
    getAuthoringContextForChunk: record("getAuthoringContextForChunk"),
    triggerWikiRefresh: record("triggerWikiRefresh"),
    getSignalSurface: record("getSignalSurface"),
  } as unknown as WikiClient;
}

/** Expected client method for an action, splitting the two authoring-context modes. */
function expectedMethod(args: Record<string, unknown>): string {
  switch (args.action) {
    case "search":
      return "searchWiki";
    case "get_page":
      return "getWikiPage";
    case "list_pages":
      return "listWikiPages";
    case "get_authoring_context":
      return args.pageId ? "getAuthoringContextForEdit" : "getAuthoringContextForChunk";
    case "create_page":
      return "createWikiPage";
    case "save_version":
      return "saveWikiVersion";
    case "restore_version":
      return "restoreWikiVersion";
    case "update_metadata":
      return "updateWikiPageMetadata";
    case "add_link":
      return "addWikiPageLink";
    case "remove_link":
      return "removeWikiPageLink";
    case "mark_no_update_needed":
      return "markNoUpdateNeeded";
    case "trigger_refresh":
      return "triggerWikiRefresh";
    case "get_signal_surface":
      return "getSignalSurface";
    default:
      throw new Error(`No expected method mapped for action ${String(args.action)}`);
  }
}

/** Runs one example through the live dispatcher; returns the handler payload + client calls. */
async function dispatch(args: Record<string, unknown>) {
  const calls: Call[] = [];
  const result = await WIKI_DISPATCH_HANDLER(recordingClient(calls) as never, args);
  const payload = JSON.parse(result.content[0].text) as Record<string, unknown>;
  return { payload, calls };
}

/** Reads the backticked action list from a `| \`orcy_wiki\` | ... |` table row. */
function listedActions(markdown: string): string[] {
  const row = markdown.match(/^\|\s*`orcy_wiki`\s*\|([^|]*)\|/m);
  if (!row) return [];
  return [...row[1].matchAll(/`([a-z_]+)`/g)].map((m) => m[1]);
}

describe("installed Wiki examples match the served dispatcher contract", () => {
  const text = readFileSync(path.join(REPO_ROOT, INSTALLED_SKILL), "utf8");
  const examples = extractExamples(text);

  it("documents every live action at least once", () => {
    const documented = new Set(examples.map((example) => example.args.action));
    expect([...documented].sort()).toEqual([...LIVE_ACTIONS].sort());
  });

  it("covers both authoring-context modes explicitly", () => {
    const authoring = examples.filter((example) => example.args.action === "get_authoring_context");
    expect(authoring.some((example) => typeof example.args.pageId === "string")).toBe(true);
    expect(
      authoring.some(
        (example) =>
          typeof example.args.from === "string" && typeof example.args.to === "string",
      ),
    ).toBe(true);
  });

  it.each(examples.map((example) => [`line ${example.line}: ${example.block}`, example] as const))(
    "%s reaches the expected client call with no validation error",
    async (_name, example) => {
      const { payload, calls } = await dispatch(example.args);
      expect(payload).not.toHaveProperty("error");
      expect(calls).toHaveLength(1);
      expect(calls[0].method).toBe(expectedMethod(example.args));
    },
  );

  it("base defects are refused by the live handlers (discriminators)", async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ action: "get_page", pageId: "page-1" }, "habitatId"],
      [{ action: "get_authoring_context", habitatId: "habitat-1" }, "from"],
      [{ action: "save_version", pageId: "page-1", content: "body" }, "habitatId"],
      [{ action: "mark_no_update_needed", pageId: "page-1" }, "habitatId"],
      [{ action: "trigger_refresh", pageId: "page-1" }, "habitatId"],
    ];
    for (const [args, missing] of cases) {
      const { payload, calls } = await dispatch(args);
      expect(payload.error, JSON.stringify(args)).toBe(
        `Missing required parameter: ${missing}`,
      );
      expect(calls, JSON.stringify(args)).toEqual([]);
    }
  });
});

describe("Wiki action listings stay accurate", () => {
  it("installed skill table lists exactly the live actions", () => {
    const text = readFileSync(path.join(REPO_ROOT, INSTALLED_SKILL), "utf8");
    expect(listedActions(text).sort()).toEqual([...LIVE_ACTIONS].sort());
  });

  it("root skill table lists exactly the live actions", () => {
    const text = readFileSync(path.join(REPO_ROOT, ROOT_SKILL), "utf8");
    expect(listedActions(text).sort()).toEqual([...LIVE_ACTIONS].sort());
  });
});
