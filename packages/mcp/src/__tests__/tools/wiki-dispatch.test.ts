import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeEach } from "vitest";
import { createMockWikiClient } from "../__fixtures__/mock-domains.js";
import {
  WIKI_DISPATCH_TOOL,
  WIKI_DISPATCH_HANDLER,
  WIKI_ACTIONS,
} from "../../tools/wiki-dispatch.js";
import { WIKI_SKILL_TEXT } from "../../tools/wiki-skill.js";
import * as wiki from "../../tools/wiki.js";

describe("WIKI_DISPATCH_TOOL", () => {
  it("has the correct name", () => {
    expect(WIKI_DISPATCH_TOOL.name).toBe("orcy_wiki");
  });

  it("includes all 13 actions in the enum", () => {
    const actionProp = WIKI_DISPATCH_TOOL.inputSchema.properties!.action as { enum?: string[] };
    expect(actionProp.enum).toEqual([
      "search",
      "get_page",
      "list_pages",
      "get_authoring_context",
      "create_page",
      "save_version",
      "restore_version",
      "update_metadata",
      "add_link",
      "remove_link",
      "mark_no_update_needed",
      "trigger_refresh",
      "get_signal_surface",
    ]);
  });

  it("requires action", () => {
    expect(WIKI_DISPATCH_TOOL.inputSchema.required).toContain("action");
  });

  it("exposes habitatId, pageId, query, title, content, targetType, linkId, from, to as shared params", () => {
    const props = WIKI_DISPATCH_TOOL.inputSchema.properties as Record<string, unknown>;
    expect(props).toHaveProperty("habitatId");
    expect(props).toHaveProperty("pageId");
    expect(props).toHaveProperty("query");
    expect(props).toHaveProperty("title");
    expect(props).toHaveProperty("content");
    expect(props).toHaveProperty("targetType");
    expect(props).toHaveProperty("linkId");
    expect(props).toHaveProperty("from");
    expect(props).toHaveProperty("to");
  });
});

describe("WIKI_ACTIONS — action routing", () => {
  it("routes search to wikiSearch", () => {
    expect(WIKI_ACTIONS["search"]).toBe(wiki.wikiSearch);
  });
  it("routes get_page to wikiGetPage", () => {
    expect(WIKI_ACTIONS["get_page"]).toBe(wiki.wikiGetPage);
  });
  it("routes list_pages to wikiListPages", () => {
    expect(WIKI_ACTIONS["list_pages"]).toBe(wiki.wikiListPages);
  });
  it("routes get_authoring_context to wikiGetAuthoringContext", () => {
    expect(WIKI_ACTIONS["get_authoring_context"]).toBe(wiki.wikiGetAuthoringContext);
  });
  it("routes create_page to wikiCreatePage", () => {
    expect(WIKI_ACTIONS["create_page"]).toBe(wiki.wikiCreatePage);
  });
  it("routes save_version to wikiSaveVersion", () => {
    expect(WIKI_ACTIONS["save_version"]).toBe(wiki.wikiSaveVersion);
  });
  it("routes restore_version to wikiRestoreVersion", () => {
    expect(WIKI_ACTIONS["restore_version"]).toBe(wiki.wikiRestoreVersion);
  });
  it("routes update_metadata to wikiUpdateMetadata", () => {
    expect(WIKI_ACTIONS["update_metadata"]).toBe(wiki.wikiUpdateMetadata);
  });
  it("routes add_link to wikiAddLink", () => {
    expect(WIKI_ACTIONS["add_link"]).toBe(wiki.wikiAddLink);
  });
  it("routes remove_link to wikiRemoveLink", () => {
    expect(WIKI_ACTIONS["remove_link"]).toBe(wiki.wikiRemoveLink);
  });
  it("routes mark_no_update_needed to wikiMarkNoUpdateNeeded", () => {
    expect(WIKI_ACTIONS["mark_no_update_needed"]).toBe(wiki.wikiMarkNoUpdateNeeded);
  });
  it("routes trigger_refresh to wikiTriggerRefresh", () => {
    expect(WIKI_ACTIONS["trigger_refresh"]).toBe(wiki.wikiTriggerRefresh);
  });

  it("routes get_signal_surface to wikiGetSignalSurface", () => {
    expect(WIKI_ACTIONS["get_signal_surface"]).toBe(wiki.wikiGetSignalSurface);
  });

  it("has exactly 13 actions", () => {
    expect(Object.keys(WIKI_ACTIONS)).toHaveLength(13);
  });

  it("every action maps to a function", () => {
    for (const handler of Object.values(WIKI_ACTIONS)) {
      expect(typeof handler).toBe("function");
    }
  });
});

describe("wiki action handlers — delegation to WikiClient", () => {
  let client: ReturnType<typeof createMockWikiClient>;

  beforeEach(() => {
    client = createMockWikiClient();
  });

  it("search → client.searchWiki with habitatId, query, and limit/offset", async () => {
    client.searchWiki.mockResolvedValue([
      { id: "p1", slug: "intro", title: "Intro", excerpt: "...", rank: 1.0 },
    ]);
    const result = await wiki.wikiSearch(client, {
      habitatId: "h-1",
      query: "alpha",
      limit: 10,
      offset: 5,
    });
    expect(client.searchWiki).toHaveBeenCalledWith("h-1", "alpha", { limit: 10, offset: 5 });
    expect(result).toEqual([
      { id: "p1", slug: "intro", title: "Intro", excerpt: "...", rank: 1.0 },
    ]);
  });

  it("search returns error when habitatId missing", async () => {
    const result = await wiki.wikiSearch(client, { query: "x" });
    expect(result).toEqual({ error: "Missing required parameter: habitatId" });
    expect(client.searchWiki).not.toHaveBeenCalled();
  });

  it("search returns error when query missing", async () => {
    const result = await wiki.wikiSearch(client, { habitatId: "h-1" });
    expect(result).toEqual({ error: "Missing required parameter: query" });
    expect(client.searchWiki).not.toHaveBeenCalled();
  });

  it("get_page → client.getWikiPage with habitatId, pageId", async () => {
    client.getWikiPage.mockResolvedValue({ id: "p1", links: [] } as never);
    await wiki.wikiGetPage(client, { habitatId: "h-1", pageId: "p-1" });
    expect(client.getWikiPage).toHaveBeenCalledWith("h-1", "p-1");
  });

  it("get_page returns error when pageId missing", async () => {
    const result = await wiki.wikiGetPage(client, { habitatId: "h-1" });
    expect(result).toEqual({ error: "Missing required parameter: pageId" });
  });

  it("list_pages → client.listWikiPages with filters", async () => {
    client.listWikiPages.mockResolvedValue([]);
    await wiki.wikiListPages(client, {
      habitatId: "h-1",
      parentId: "p-1",
      tag: "design",
      status: "draft",
    });
    expect(client.listWikiPages).toHaveBeenCalledWith("h-1", {
      parentId: "p-1",
      tag: "design",
      status: "draft",
    });
  });

  it("list_pages works with no filters", async () => {
    client.listWikiPages.mockResolvedValue([]);
    await wiki.wikiListPages(client, { habitatId: "h-1" });
    expect(client.listWikiPages).toHaveBeenCalledWith("h-1", {});
  });

  it("get_authoring_context with pageId → client.getAuthoringContextForEdit", async () => {
    client.getAuthoringContextForEdit.mockResolvedValue({ habitatId: "h-1" } as never);
    const result = await wiki.wikiGetAuthoringContext(client, {
      habitatId: "h-1",
      pageId: "p-1",
    });
    expect(client.getAuthoringContextForEdit).toHaveBeenCalledWith("h-1", "p-1");
    expect(result).toEqual({ habitatId: "h-1" });
  });

  it("get_authoring_context with from/to → client.getAuthoringContextForChunk", async () => {
    client.getAuthoringContextForChunk.mockResolvedValue({ habitatId: "h-1" } as never);
    const result = await wiki.wikiGetAuthoringContext(client, {
      habitatId: "h-1",
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-01-08T00:00:00.000Z",
    });
    expect(client.getAuthoringContextForChunk).toHaveBeenCalledWith("h-1", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-01-08T00:00:00.000Z",
    });
    expect(result).toEqual({ habitatId: "h-1" });
  });

  it("get_authoring_context with from/to + query forwards the query", async () => {
    client.getAuthoringContextForChunk.mockResolvedValue({ habitatId: "h-1" } as never);
    await wiki.wikiGetAuthoringContext(client, {
      habitatId: "h-1",
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-01-08T00:00:00.000Z",
      query: "auth",
    });
    expect(client.getAuthoringContextForChunk).toHaveBeenCalledWith("h-1", {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-01-08T00:00:00.000Z",
      query: "auth",
    });
  });

  it("get_authoring_context returns error when habitatId missing", async () => {
    const result = await wiki.wikiGetAuthoringContext(client, { pageId: "p-1" });
    expect(result).toEqual({ error: "Missing required parameter: habitatId" });
  });

  it("get_authoring_context returns error when from missing in chunk mode", async () => {
    const result = await wiki.wikiGetAuthoringContext(client, {
      habitatId: "h-1",
      to: "2026-01-08T00:00:00.000Z",
    });
    expect(result).toEqual({ error: "Missing required parameter: from" });
  });

  it("get_authoring_context returns error when to missing in chunk mode", async () => {
    const result = await wiki.wikiGetAuthoringContext(client, {
      habitatId: "h-1",
      from: "2026-01-01T00:00:00.000Z",
    });
    expect(result).toEqual({ error: "Missing required parameter: to" });
  });

  it("create_page → client.createWikiPage with title, content, parentId, tags", async () => {
    client.createWikiPage.mockResolvedValue({ id: "p-new" } as never);
    await wiki.wikiCreatePage(client, {
      habitatId: "h-1",
      title: "New page",
      content: "body",
      parentId: "p-1",
      tags: ["design", "draft"],
    });
    expect(client.createWikiPage).toHaveBeenCalledWith("h-1", {
      title: "New page",
      content: "body",
      parentId: "p-1",
      tags: ["design", "draft"],
    });
  });

  it("create_page returns error when title missing", async () => {
    const result = await wiki.wikiCreatePage(client, { habitatId: "h-1", content: "x" });
    expect(result).toEqual({ error: "Missing required parameter: title" });
  });

  it("create_page returns error when content missing", async () => {
    const result = await wiki.wikiCreatePage(client, { habitatId: "h-1", title: "t" });
    expect(result).toEqual({ error: "Missing required parameter: content" });
  });

  it("save_version → client.saveWikiVersion with editSummary", async () => {
    client.saveWikiVersion.mockResolvedValue({ id: "p-1" } as never);
    await wiki.wikiSaveVersion(client, {
      habitatId: "h-1",
      pageId: "p-1",
      title: "Updated",
      content: "new body",
      editSummary: "fixed typo",
    });
    expect(client.saveWikiVersion).toHaveBeenCalledWith("h-1", "p-1", {
      title: "Updated",
      content: "new body",
      editSummary: "fixed typo",
    });
  });

  it("restore_version → client.restoreWikiVersion with versionNumber coerced to number", async () => {
    client.restoreWikiVersion.mockResolvedValue({ id: "p-1" } as never);
    await wiki.wikiRestoreVersion(client, {
      habitatId: "h-1",
      pageId: "p-1",
      versionNumber: "3",
    });
    expect(client.restoreWikiVersion).toHaveBeenCalledWith("h-1", "p-1", 3);
  });

  it("restore_version returns error when versionNumber missing", async () => {
    const result = await wiki.wikiRestoreVersion(client, { habitatId: "h-1", pageId: "p-1" });
    expect(result).toEqual({ error: "Missing required parameter: versionNumber" });
  });

  it("update_metadata → client.updateWikiPageMetadata with status validation", async () => {
    client.updateWikiPageMetadata.mockResolvedValue({ id: "p-1" } as never);
    await wiki.wikiUpdateMetadata(client, {
      habitatId: "h-1",
      pageId: "p-1",
      status: "published",
    });
    expect(client.updateWikiPageMetadata).toHaveBeenCalledWith("h-1", "p-1", {
      status: "published",
    });
  });

  it("update_metadata returns error for invalid status", async () => {
    const result = await wiki.wikiUpdateMetadata(client, {
      habitatId: "h-1",
      pageId: "p-1",
      status: "bogus",
    });
    expect(result).toEqual({
      error: "Invalid status. Must be one of: draft, published",
    });
    expect(client.updateWikiPageMetadata).not.toHaveBeenCalled();
  });

  it("update_metadata returns error when no patch fields provided", async () => {
    const result = await wiki.wikiUpdateMetadata(client, { habitatId: "h-1", pageId: "p-1" });
    expect(result).toEqual({
      error: "At least one of parentId, tags, status, coverageFrom, coverageTo is required",
    });
  });

  it("add_link → client.addWikiPageLink with valid targetType", async () => {
    client.addWikiPageLink.mockResolvedValue({ id: "l-1" } as never);
    await wiki.wikiAddLink(client, {
      habitatId: "h-1",
      pageId: "p-1",
      targetType: "mission",
      targetId: "m-1",
      note: "see also",
    });
    expect(client.addWikiPageLink).toHaveBeenCalledWith("h-1", "p-1", {
      targetType: "mission",
      targetId: "m-1",
      note: "see also",
    });
  });

  it("add_link returns error for invalid targetType", async () => {
    const result = await wiki.wikiAddLink(client, {
      habitatId: "h-1",
      pageId: "p-1",
      targetType: "nonsense",
      targetId: "x",
    });
    if (!("error" in result)) throw new Error("expected an error result");
    expect(result.error).toMatch(/Invalid targetType/);
    expect(client.addWikiPageLink).not.toHaveBeenCalled();
  });

  it("add_link returns error when targetId missing", async () => {
    const result = await wiki.wikiAddLink(client, {
      habitatId: "h-1",
      pageId: "p-1",
      targetType: "mission",
    });
    expect(result).toEqual({ error: "Missing required parameter: targetId" });
  });

  it("remove_link → client.removeWikiPageLink with habitatId, pageId, linkId", async () => {
    client.removeWikiPageLink.mockResolvedValue({ success: true } as never);
    await wiki.wikiRemoveLink(client, { habitatId: "h-1", pageId: "p-1", linkId: "l-1" });
    expect(client.removeWikiPageLink).toHaveBeenCalledWith("h-1", "p-1", "l-1");
  });

  it("remove_link returns error when linkId missing", async () => {
    const result = await wiki.wikiRemoveLink(client, { habitatId: "h-1", pageId: "p-1" });
    expect(result).toEqual({ error: "Missing required parameter: linkId" });
  });

  it("mark_no_update_needed → client.markNoUpdateNeeded with from, to, reason", async () => {
    client.markNoUpdateNeeded.mockResolvedValue({
      id: "m-1",
      habitatId: "h-1",
      coverageFrom: "2026-01-01T00:00:00Z",
      coverageTo: "2026-01-08T00:00:00Z",
      markerType: "no_update_needed",
      pageId: null,
      reason: "no new primitives",
      createdBy: "human-1",
      createdAt: "2026-01-01T00:00:00Z",
    } as never);
    await wiki.wikiMarkNoUpdateNeeded(client, {
      habitatId: "h-1",
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-08T00:00:00Z",
      reason: "no new primitives",
    });
    expect(client.markNoUpdateNeeded).toHaveBeenCalledWith("h-1", {
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-08T00:00:00Z",
      reason: "no new primitives",
    });
  });

  it("mark_no_update_needed returns error when from missing", async () => {
    const result = await wiki.wikiMarkNoUpdateNeeded(client, {
      habitatId: "h-1",
      to: "2026-01-08T00:00:00Z",
    });
    expect(result).toEqual({ error: "Missing required parameter: from" });
  });

  it("trigger_refresh → client.triggerWikiRefresh with habitatId", async () => {
    client.triggerWikiRefresh.mockResolvedValue({ tasksCreated: 1 } as never);
    const result = await wiki.wikiTriggerRefresh(client, { habitatId: "h-1" });
    expect(client.triggerWikiRefresh).toHaveBeenCalledWith("h-1");
    expect(result).toEqual({ tasksCreated: 1 });
  });

  it("trigger_refresh returns error when habitatId missing", async () => {
    const result = await wiki.wikiTriggerRefresh(client, {});
    expect(result).toEqual({ error: "Missing required parameter: habitatId" });
  });

  it("get_signal_surface → client.getSignalSurface with signalClass='both' by default", async () => {
    client.getSignalSurface.mockResolvedValue({
      experiencePatterns: [],
      findings: [],
      unstructuredFindings: [],
    });
    const result = await wiki.wikiGetSignalSurface(client, { habitatId: "h-1" });
    expect(client.getSignalSurface).toHaveBeenCalledWith("h-1", { signalClass: "both" });
    expect(result).toEqual({
      experiencePatterns: [],
      findings: [],
      unstructuredFindings: [],
    });
  });

  it("get_signal_surface forwards domain + timeWindow + signalClass", async () => {
    client.getSignalSurface.mockResolvedValue({ experiencePatterns: [] });
    await wiki.wikiGetSignalSurface(client, {
      habitatId: "h-1",
      domain: "backend",
      timeWindow: "7 days",
      signalClass: "experience",
    });
    expect(client.getSignalSurface).toHaveBeenCalledWith("h-1", {
      domain: "backend",
      timeWindow: "7 days",
      signalClass: "experience",
    });
  });

  it("get_signal_surface returns error when habitatId missing", async () => {
    const result = await wiki.wikiGetSignalSurface(client, {});
    expect(result).toEqual({ error: "Missing required parameter: habitatId" });
    expect(client.getSignalSurface).not.toHaveBeenCalled();
  });

  it("get_signal_surface returns error on invalid signalClass", async () => {
    const result = await wiki.wikiGetSignalSurface(client, {
      habitatId: "h-1",
      signalClass: "garbage",
    });
    expect(result).toEqual({
      error: "Invalid signalClass. Must be one of: experience, finding, both, detected",
    });
    expect(client.getSignalSurface).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Paging guidance + served behavior (#457). The registered descriptor and the
// rendered skill guide are the surfaces an agent reads BEFORE calling, so a
// claim they make is a contract claim. Only `search` forwards paging; the
// list action returns the full filtered set. These guards pin both halves:
// the guidance must not advertise list paging, and the synthetic dispatch
// proves list still ignores limit/offset while search forwards them.
// ---------------------------------------------------------------------------

describe("wiki paging guidance — discoverable surfaces", () => {
  const props = WIKI_DISPATCH_TOOL.inputSchema.properties as Record<
    string,
    { description?: string }
  >;

  /**
   * The rendered guide bullet for one action, bounded at the next action
   * bullet. A boundary-crossing regex would accept the `list_pages` bullet's
   * cross-reference (`use \`search\` ... \`limit\`/\`offset\``) as proof that
   * the `search` bullet is paged, so every guide assertion reads one bullet.
   */
  function actionBullet(text: string, action: string): string {
    const marker = `- **\`${action}\`**`;
    const start = text.indexOf(marker);
    if (start === -1) return "";
    const rest = text.slice(start + marker.length);
    const end = rest.search(/\n- \*\*/);
    return end === -1 ? rest : rest.slice(0, end);
  }

  it("documents integer search paging bounds in the descriptor", () => {
    expect(props.limit?.description).toMatch(/search/);
    expect(props.limit?.description).toMatch(/integer 1-100/);
    expect(props.limit?.description).toMatch(/default 20/);
    expect(props.offset?.description).toMatch(/search/);
    expect(props.offset?.description).toMatch(/integer >= 0/);
    expect(props.offset?.description).toMatch(/default 0/);
  });

  it("does not advertise paging for list_pages in the descriptor", () => {
    expect(props.limit?.description).not.toMatch(/list_pages/);
    expect(props.offset?.description).not.toMatch(/list_pages/);
  });

  it("identifies list_pages filters and keeps their null handling accurate", () => {
    expect(props.parentId?.description).toMatch(/list_pages/);
    expect(props.status?.description).toMatch(/list_pages/);
    expect(props.tag?.description).toMatch(/list_pages/);
    expect(props.parentId?.description).toMatch(/treated as omitted by list_pages/);
    expect(props.parentId?.description).toMatch(/null = root for create_page\/update_metadata/);
  });

  it("keeps search paging and integer bounds in the search bullet", () => {
    const searchBullet = actionBullet(WIKI_SKILL_TEXT, "search");
    expect(searchBullet).toMatch(/`limit`[\s\S]*?integer 1-100, default 20/);
    expect(searchBullet).toMatch(/`offset`[\s\S]*?nonnegative integer, default 0/);
  });

  it("keeps list completeness, filter meaning, and its search cross-reference in the list bullet", () => {
    const listBullet = actionBullet(WIKI_SKILL_TEXT, "list_pages");
    expect(listBullet).toMatch(/not paged/);
    expect(listBullet).toMatch(/parent page ID filters the list/);
    expect(listBullet).toMatch(/omitting it \(or passing\s+null\) leaves the list unfiltered/);
    expect(listBullet).toMatch(/there is no root-only null mode/);
    expect(listBullet).toMatch(/`search`[\s\S]*?`limit`\/`offset`/);
  });

  it("rejects a search bullet that loses paging while list still cross-references it", () => {
    // Negative control for the guard itself: only the search bullet loses its
    // paging sentence; the list bullet still names `limit`/`offset`. A regex
    // spanning bullet boundaries (the pre-fix guard) would still pass here.
    const withoutSearchPaging = WIKI_SKILL_TEXT.replace(
      /Results are paged:[\s\S]*?`offset` \(nonnegative integer, default 0\)\./,
      "Use before starting work in an unfamiliar area.",
    );
    expect(withoutSearchPaging).not.toBe(WIKI_SKILL_TEXT);
    expect(withoutSearchPaging).toMatch(/`search`[\s\S]*?`limit`[\s\S]*?`offset`/);
    const searchBullet = actionBullet(withoutSearchPaging, "search");
    expect(searchBullet).not.toBe("");
    expect(searchBullet).not.toMatch(/`limit`/);
    expect(searchBullet).not.toMatch(/`offset`/);
  });
});

describe("wiki paging dispatch — synthetic served call", () => {
  let client: ReturnType<typeof createMockWikiClient>;

  beforeEach(() => {
    client = createMockWikiClient();
  });

  it("list_pages ignores limit/offset and still forwards its filters", async () => {
    client.listWikiPages.mockResolvedValue([]);
    const result = await WIKI_DISPATCH_HANDLER(client as never, {
      action: "list_pages",
      habitatId: "h-1",
      tag: "design",
      status: "published",
      limit: 5,
      offset: 10,
    });
    expect(result.isError).toBeFalsy();
    expect(client.listWikiPages).toHaveBeenCalledWith("h-1", {
      tag: "design",
      status: "published",
    });
  });

  it("list_pages with only paging args calls the client with no filters", async () => {
    client.listWikiPages.mockResolvedValue([]);
    await WIKI_DISPATCH_HANDLER(client as never, {
      action: "list_pages",
      habitatId: "h-1",
      limit: 5,
      offset: 10,
    });
    expect(client.listWikiPages).toHaveBeenCalledWith("h-1", {});
  });

  it("search forwards limit/offset through the served dispatcher", async () => {
    client.searchWiki.mockResolvedValue([]);
    const result = await WIKI_DISPATCH_HANDLER(client as never, {
      action: "search",
      habitatId: "h-1",
      query: "auth",
      limit: 5,
      offset: 10,
    });
    expect(result.isError).toBeFalsy();
    expect(client.searchWiki).toHaveBeenCalledWith("h-1", "auth", {
      limit: 5,
      offset: 10,
    });
  });
});

describe("installed skill Wiki examples — paging guidance", () => {
  const repoRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "..",
    "..",
    "..",
  );
  const examples = readFileSync(
    path.join(repoRoot, "packages/installer/skills/orcy-mcp-usage/SKILL.md"),
    "utf8",
  )
    .split("\n")
    .filter((line) => line.includes("orcy_wiki({ action:"));

  it("shows search with an explicit limit and offset", () => {
    const search = examples.filter((line) => line.includes('action: "search"'));
    expect(search).toHaveLength(1);
    expect(search[0]).toContain("limit:");
    expect(search[0]).toContain("offset:");
  });

  it("does not show list_pages with paging arguments", () => {
    const list = examples.filter((line) => line.includes('action: "list_pages"'));
    expect(list).toHaveLength(1);
    expect(list[0]).not.toContain("limit:");
    expect(list[0]).not.toContain("offset:");
  });
});
